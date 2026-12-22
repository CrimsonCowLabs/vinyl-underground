package nativeapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/deluan/rest"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/httprate"
	ua "github.com/mileusna/useragent"
	"github.com/navidrome/navidrome/log"
	"github.com/navidrome/navidrome/model/request"
	"github.com/navidrome/navidrome/utils/cache"
)

// What the web app may send per request, and how often per Listener. It sends about 6 requests a
// minute while playing, with at most 100 events in each.
const (
	maxPlaybackEvents       = 100
	maxPlaybackEventsBody   = 64 << 10
	maxPlaybackEventsPerMin = 30 // requests
)

// playbackEventDetails has the known event types, each with the details it may carry. Keep it in
// step with EVENT_DETAILS in ui/src/diagnostics/playbackDiagnostics.js.
var playbackEventDetails = map[string][]string{
	"trackEnded":             nil,
	"downloadAheadStarted":   nil,
	"downloadAheadReady":     nil,
	"downloadAheadFailed":    {"network", "response"},
	"downloadAheadCancelled": nil,
	"loadStarted":            {"memory", "download", "network"},
	"playing":                nil,
	"paused":                 nil,
	"stalled":                {"waiting", "slow"},
	"playbackError":          {"aborted", "network", "decode", "notSupported", "noSource"},
	"retryStarted":           nil,
	"retryFailed":            {"network", "response"},
	"retryGaveUp":            nil,
	"connectionLost":         {"device", "server"},
	"connectionReturned":     {"device", "server"},
	"screenHidden":           nil,
	"screenShown":            nil,
}

var (
	diagnosticsDeviceID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	// No dots, so a login or stream token (a JWT) is never taken for a Track ID
	diagnosticsTrackID    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,36}$`)
	notInDiagnosticsAgent = regexp.MustCompile(`[^A-Za-z0-9 ._-]+`)
)

// playbackEvent is something the player did on a Listener's device.
type playbackEvent struct {
	// Seq numbers the device's events in order, and is never used again on that device.
	Seq      int64  `json:"seq"`
	Time     int64  `json:"time"` // Unix time in milliseconds, by the device's clock
	Type     string `json:"type"`
	TrackID  string `json:"trackId"`
	Detail   string `json:"detail"`
	Attempt  *int   `json:"attempt"`
	Position *int   `json:"position"` // seconds into the Track
}

func (e playbackEvent) valid() bool {
	details, known := playbackEventDetails[e.Type]
	within := func(n *int, low, high int) bool { return n == nil || (*n >= low && *n <= high) }
	return known &&
		e.Seq > 0 &&
		e.Time > 0 && time.UnixMilli(e.Time).Year() < 10000 &&
		(e.TrackID == "" || diagnosticsTrackID.MatchString(e.TrackID)) &&
		(e.Detail == "" || slices.Contains(details, e.Detail)) &&
		within(e.Attempt, 1, 1000) &&
		within(e.Position, 0, 1_000_000)
}

type playbackEventBatch struct {
	Device string            `json:"device"`
	Events []json.RawMessage `json:"events"`
}

type playbackEventCounts struct {
	Accepted int `json:"accepted"` // logged, now or when they were sent before
	Rejected int `json:"rejected"` // never logged, so sending them again is no use
}

// playbackDiagnostics writes the player events a Listener's device recorded to the log. The log is
// the only place they are kept.
type playbackDiagnostics struct {
	mu sync.Mutex
	// logged has the last Seq logged for each Listener's device. A device sends an event again when
	// it never got the answer. Forgotten at a restart, so such an event may then be logged twice.
	logged cache.SimpleCache[string, int64]
}

// addPlaybackDiagnosticsRoute takes the events of the Playback diagnostics switch. Its caller
// leaves out JWTRefresher: the events are sent in the background, which shouldn't keep a login
// alive, and an answer that comes after signing out would store the refreshed token again.
func (api *Router) addPlaybackDiagnosticsRoute(r chi.Router) {
	diagnostics := &playbackDiagnostics{
		logged: cache.NewSimpleCache[string, int64](cache.Options{SizeLimit: 1000, DefaultTTL: 7 * 24 * time.Hour}),
	}
	limiter := httprate.LimitBy(maxPlaybackEventsPerMin, time.Minute, func(r *http.Request) (string, error) {
		user, _ := request.UserFrom(r.Context())
		return user.ID, nil
	})
	r.With(limiter).Post("/playbackDiagnostics", diagnostics.receive)
}

func (d *playbackDiagnostics) receive(w http.ResponseWriter, r *http.Request) {
	arrivedAt := time.Now()
	var batch playbackEventBatch
	err := decodeStrict(http.MaxBytesReader(w, r.Body, maxPlaybackEventsBody), &batch)
	if _, tooLarge := errors.AsType[*http.MaxBytesError](err); tooLarge {
		refusePlaybackEvents(w, r, http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil || !diagnosticsDeviceID.MatchString(batch.Device) || len(batch.Events) > maxPlaybackEvents {
		refusePlaybackEvents(w, r, http.StatusBadRequest)
		return
	}
	if err := rest.RespondWithJSON(w, http.StatusOK, d.log(r, batch, arrivedAt)); err != nil {
		log.Error(r.Context(), "Error writing playback diagnostics response", err)
	}
}

// refusePlaybackEvents tells the app that this server, not a proxy in between, will never take the
// request, so it drops the events in it.
func refusePlaybackEvents(w http.ResponseWriter, r *http.Request, status int) {
	if err := rest.RespondWithJSON(w, status, map[string]bool{"refused": true}); err != nil {
		log.Error(r.Context(), "Error writing playback diagnostics response", err)
	}
}

// log writes a line for each valid event that isn't in the log yet. What a rejected event held is
// never logged.
func (d *playbackDiagnostics) log(r *http.Request, batch playbackEventBatch, arrivedAt time.Time) playbackEventCounts {
	user, _ := request.UserFrom(r.Context())
	source := []any{
		"username", user.UserName,
		"device", describeDevice(r.UserAgent()),
		"deviceId", batch.Device[:8],
		"arrivedAt", logTime(arrivedAt),
	}
	key := user.ID + "/" + batch.Device

	// One batch at a time, so two tabs sending the same events don't both log them
	d.mu.Lock()
	defer d.mu.Unlock()
	last, _ := d.logged.Get(key)
	var counts playbackEventCounts
	for _, raw := range batch.Events {
		var event playbackEvent
		if err := decodeStrict(bytes.NewReader(raw), &event); err != nil || !event.valid() {
			counts.Rejected++
			continue
		}
		counts.Accepted++
		if event.Seq <= last {
			continue
		}
		last = event.Seq
		log.Info(slices.Concat([]any{r.Context(), "Playback event"}, event.logFields(), source)...)
	}
	_ = d.logged.Add(key, last)
	if counts.Rejected > 0 {
		log.Warn(slices.Concat([]any{r.Context(), "Rejected playback events", "count", counts.Rejected}, source)...)
	}
	return counts
}

func (e playbackEvent) logFields() []any {
	fields := []any{"event", e.Type, "seq", e.Seq, "deviceTime", logTime(time.UnixMilli(e.Time))}
	if e.TrackID != "" {
		fields = append(fields, "trackId", e.TrackID)
	}
	if e.Detail != "" {
		fields = append(fields, "detail", e.Detail)
	}
	if e.Attempt != nil {
		fields = append(fields, "attempt", *e.Attempt)
	}
	if e.Position != nil {
		fields = append(fields, "position", *e.Position)
	}
	return fields
}

// logTime formats both of an event's times alike, in the server's time zone.
func logTime(t time.Time) string {
	return t.Local().Format("2006-01-02T15:04:05.000Z07:00")
}

// describeDevice names the browser and system a User-Agent belongs to, e.g. "Chrome 143 on
// Android 10". The header can hold anything, so only plain characters are kept.
func describeDevice(userAgent string) string {
	agent := ua.Parse(userAgent)
	major, _, _ := strings.Cut(agent.Version, ".")
	name := strings.TrimSpace(agent.Name + " " + major)
	if agent.OS != "" {
		name += " on " + strings.TrimSpace(agent.OS+" "+agent.OSVersion)
	}
	name = notInDiagnosticsAgent.ReplaceAllString(name, "")
	return name[:min(len(name), 60)]
}

// decodeStrict decodes a single JSON value with no fields v doesn't have.
func decodeStrict(r io.Reader, v any) error {
	decoder := json.NewDecoder(r)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.Join(errors.New("more than one JSON value"), err)
	}
	return nil
}
