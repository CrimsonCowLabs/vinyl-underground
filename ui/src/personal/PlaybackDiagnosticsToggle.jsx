import { useState } from 'react'
import { useTranslate } from 'react-admin'
import {
  FormControl,
  FormControlLabel,
  FormHelperText,
  Switch,
} from '@material-ui/core'
import { playbackDiagnostics } from '../diagnostics'

// The switch that sends what the player does to the server's log. It has its
// own place in localStorage, not the settings', which are reset on signing out:
// a login that expires shouldn't end a diagnosis.
export const PlaybackDiagnosticsToggle = () => {
  const translate = useTranslate()
  const [enabled, setEnabled] = useState(playbackDiagnostics.isEnabled)

  const onChange = (event) => {
    playbackDiagnostics.setEnabled(event.target.checked)
    setEnabled(playbackDiagnostics.isEnabled())
  }

  return (
    <FormControl>
      <FormControlLabel
        control={
          <Switch
            id="playbackDiagnostics"
            color="primary"
            checked={enabled}
            onChange={onChange}
            inputProps={{
              'aria-describedby': 'playback-diagnostics-helper-text',
            }}
          />
        }
        label={
          <span>
            {translate('menu.personal.options.playbackDiagnostics.name')}
          </span>
        }
      />
      <FormHelperText id="playback-diagnostics-helper-text">
        {translate('menu.personal.options.playbackDiagnostics.help')}
      </FormHelperText>
    </FormControl>
  )
}
