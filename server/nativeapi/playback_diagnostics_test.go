package nativeapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/navidrome/navidrome/conf"
	"github.com/navidrome/navidrome/conf/configtest"
	"github.com/navidrome/navidrome/consts"
	"github.com/navidrome/navidrome/core/auth"
	"github.com/navidrome/navidrome/log"
	"github.com/navidrome/navidrome/model"
	"github.com/navidrome/navidrome/server"
	"github.com/navidrome/navidrome/tests"
	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"github.com/sirupsen/logrus"
)

var _ = Describe("Playback diagnostics endpoint", func() {
	const (
		phone     = "0b6f7f2e-6f0e-4b0e-9a51-0f6f5a1f9c11"
		tablet    = "7c1d2f7a-3c55-4d2b-8a0d-2b9d1c6e4f22"
		androidUA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36"
	)
	var (
		router     http.Handler
		output     *bytes.Buffer
		alice, bob string // login tokens
		userAgent  string
	)

	BeforeEach(func() {
		DeferCleanup(configtest.SetupConfig())
		conf.Server.EnableSharing = false
		conf.Server.SessionTimeout = time.Minute
		ds := &tests.MockDataStore{}
		auth.Init(ds)
		router = server.JWTVerifier(New(ds, nil, nil, nil, tests.NewMockLibraryService(), tests.NewMockUserService(), nil, nil, nil, nil, nil, nil, nil, nil))

		login := func(id, name string) string {
			user := model.User{ID: id, UserName: name, NewPassword: "pass"}
			Expect(ds.User(context.TODO()).Put(&user)).To(Succeed())
			token, err := auth.CreateToken(&user)
			Expect(err).ToNot(HaveOccurred())
			return token
		}
		alice, bob = login("u1", "alice"), login("u2", "bob")
		userAgent = androidUA

		// The log as it is written, at the default level
		output = &bytes.Buffer{}
		logger := logrus.New()
		logger.SetOutput(output)
		logger.SetLevel(logrus.TraceLevel)
		previous, level := log.SetDefaultLogger(logger), log.CurrentLevel()
		log.SetLevel(log.LevelInfo)
		DeferCleanup(func() {
			log.SetDefaultLogger(previous)
			log.SetLevel(level)
		})
	})

	post := func(token, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/playbackDiagnostics", strings.NewReader(body))
		req.Header.Set("User-Agent", userAgent)
		if token != "" {
			req.Header.Set(consts.UIAuthorizationHeader, "Bearer "+token)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	batch := func(device string, events ...string) string {
		return fmt.Sprintf(`{"device":%q,"events":[%s]}`, device, strings.Join(events, ","))
	}
	event := func(seq int, kind string) string {
		return fmt.Sprintf(`{"seq":%d,"time":1782000000123,"type":%q}`, seq, kind)
	}
	lines := func() []string {
		return strings.FieldsFunc(output.String(), func(r rune) bool { return r == '\n' })
	}
	counts := func(w *httptest.ResponseRecorder) (accepted, rejected int) {
		GinkgoHelper()
		Expect(w.Code).To(Equal(http.StatusOK))
		var body struct{ Accepted, Rejected int }
		Expect(json.Unmarshal(w.Body.Bytes(), &body)).To(Succeed())
		return body.Accepted, body.Rejected
	}

	It("logs one line per event, with both times, the Listener and the device", func() {
		w := post(alice, batch(phone,
			`{"seq":1,"time":1782000000123,"type":"loadStarted","trackId":"4uLU6hMCjMI75M1A2tKUQC","detail":"memory"}`,
			`{"seq":2,"time":1782000004567,"type":"retryStarted","trackId":"4uLU6hMCjMI75M1A2tKUQC","attempt":3,"position":71}`,
		))
		accepted, rejected := counts(w)
		Expect(accepted).To(Equal(2))
		Expect(rejected).To(BeZero())

		Expect(lines()).To(HaveLen(2))
		Expect(lines()[0]).To(And(
			ContainSubstring("level=info"),
			ContainSubstring(`msg="Playback event"`),
			ContainSubstring("event=loadStarted"),
			ContainSubstring("detail=memory"),
			ContainSubstring("trackId=4uLU6hMCjMI75M1A2tKUQC"),
			ContainSubstring("username=alice"),
			ContainSubstring(`device="Chrome 143 on Android 10"`),
			ContainSubstring("deviceId=0b6f7f2e"),
			ContainSubstring("seq=1"),
			ContainSubstring(time.UnixMilli(1782000000123).Format("2006-01-02T15:04:05.000")),
			ContainSubstring("arrivedAt="),
		))
		Expect(lines()[1]).To(And(
			ContainSubstring("event=retryStarted"),
			ContainSubstring("attempt=3"),
			ContainSubstring("position=71"),
		))
	})

	It("needs a signed-in Listener", func() {
		Expect(post("", batch(phone, event(1, "playing"))).Code).To(Equal(http.StatusUnauthorized))
		Expect(lines()).To(BeEmpty())
	})

	It("doesn't refresh the login token, so a late answer can't sign a Listener back in", func() {
		w := post(alice, batch(phone, event(1, "playing")))
		Expect(w.Code).To(Equal(http.StatusOK))
		Expect(w.Header().Get(consts.UIAuthorizationHeader)).To(BeEmpty())
	})

	Describe("events sent again", func() {
		It("logs an event once when a batch is sent again with newer events", func() {
			post(alice, batch(phone, event(1, "playing"), event(2, "paused")))
			accepted, rejected := counts(post(alice, batch(phone, event(1, "playing"), event(2, "paused"), event(5, "stalled"))))
			Expect(accepted).To(Equal(3))
			Expect(rejected).To(BeZero())
			Expect(lines()).To(HaveLen(3))
			Expect(lines()[2]).To(ContainSubstring("event=stalled"))
		})

		It("counts each device and each Listener on its own", func() {
			post(alice, batch(phone, event(7, "playing")))
			post(alice, batch(tablet, event(1, "playing")))
			post(bob, batch(phone, event(3, "playing")))
			Expect(lines()).To(HaveLen(3))
		})
	})

	DescribeTable("rejects an event it doesn't know, and logs the others",
		func(bad string) {
			accepted, rejected := counts(post(alice, batch(phone, event(1, "playing"), bad, event(3, "paused"))))
			Expect(accepted).To(Equal(2))
			Expect(rejected).To(Equal(1))

			Expect(lines()).To(HaveLen(3))
			Expect(output.String()).To(And(
				ContainSubstring("event=playing"),
				ContainSubstring("event=paused"),
				ContainSubstring("level=warning"),
				Not(ContainSubstring("evil")),
			))
		},
		Entry("unknown type", `{"seq":2,"time":1,"type":"evil"}`),
		Entry("unknown field", `{"seq":2,"time":1,"type":"playing","url":"http://evil/?jwt=x"}`),
		Entry("a detail that isn't one of the type's", `{"seq":2,"time":1,"type":"loadStarted","detail":"http://evil/"}`),
		Entry("a detail for a type that has none", `{"seq":2,"time":1,"type":"playing","detail":"evil"}`),
		Entry("a URL as Track ID", `{"seq":2,"time":1,"type":"playing","trackId":"http://evil/"}`),
		Entry("a login token as Track ID", `{"seq":2,"time":1,"type":"playing","trackId":"eyJhbGci.evil.c2ln"}`),
		Entry("a line break in the Track ID", `{"seq":2,"time":1,"type":"playing","trackId":"a\nevil"}`),
		Entry("a trailing line break in the Track ID", `{"seq":2,"time":1,"type":"playing","trackId":"evil\n"}`),
		Entry("a Track ID that is too long", `{"seq":2,"time":1,"type":"playing","trackId":"evil`+strings.Repeat("a", 40)+`"}`),
		Entry("no sequence number", `{"time":1,"type":"playing"}`),
		Entry("no time", `{"seq":2,"type":"playing"}`),
		Entry("a time out of range", `{"seq":2,"time":999999999999999999,"type":"playing"}`),
		Entry("a negative position", `{"seq":2,"time":1,"type":"playing","position":-1}`),
		Entry("an attempt out of range", `{"seq":2,"time":1,"type":"retryStarted","attempt":1000000}`),
		Entry("a wrong type of value", `{"seq":2,"time":"evil","type":"playing"}`),
		Entry("not an object", `"evil"`),
		Entry("null", `null`),
	)

	DescribeTable("refuses a request that isn't a batch of events",
		func(body string, status int) {
			w := post(alice, body)
			Expect(w.Code).To(Equal(status))
			// What tells the app that it is no proxy refusing
			Expect(w.Body.String()).To(MatchJSON(`{"refused":true}`))
			Expect(lines()).To(BeEmpty())
		},
		Entry("not JSON", `evil`, http.StatusBadRequest),
		Entry("unknown field", `{"device":"`+phone+`","events":[],"token":"x"}`, http.StatusBadRequest),
		Entry("no device", `{"events":[{"seq":1,"time":1,"type":"playing"}]}`, http.StatusBadRequest),
		Entry("a device that isn't a UUID", `{"device":"evil","events":[{"seq":1,"time":1,"type":"playing"}]}`, http.StatusBadRequest),
		Entry("something after the batch", `{"device":"`+phone+`","events":[]} {}`, http.StatusBadRequest),
		Entry("too many events", `{"device":"`+phone+`","events":[1`+strings.Repeat(",1", 100)+`]}`, http.StatusBadRequest),
		Entry("too large", `{"device":"`+phone+`","events":["`+strings.Repeat("a", 64<<10)+`"]}`, http.StatusRequestEntityTooLarge),
	)

	It("limits how often a Listener can send", func() {
		for range 30 {
			Expect(post(alice, batch(phone)).Code).To(Equal(http.StatusOK))
		}
		Expect(post(alice, batch(phone, event(1, "playing"))).Code).To(Equal(http.StatusTooManyRequests))
		Expect(post(bob, batch(phone, event(1, "playing"))).Code).To(Equal(http.StatusOK))
		Expect(lines()).To(HaveLen(1))
	})

	It("keeps a User-Agent from adding URLs or lines to the log", func() {
		userAgent = "Evil/1.0 (X; http://evil/?jwt=x \" level=error)\r\n" + strings.Repeat("x", 500)
		post(alice, batch(phone, event(1, "playing")))
		Expect(lines()).To(HaveLen(1))
		Expect(lines()[0]).ToNot(Or(ContainSubstring("://"), ContainSubstring("jwt=")))
		Expect(len(lines()[0])).To(BeNumerically("<", 400))
	})
})
