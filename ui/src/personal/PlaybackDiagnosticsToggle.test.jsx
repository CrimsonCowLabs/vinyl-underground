import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { describe, beforeEach, afterEach, it, expect } from 'vitest'
import { PlaybackDiagnosticsToggle } from './PlaybackDiagnosticsToggle'
import { playbackDiagnostics } from '../diagnostics'

describe('PlaybackDiagnosticsToggle', () => {
  beforeEach(() => playbackDiagnostics.setEnabled(false))
  afterEach(() => {
    cleanup()
    playbackDiagnostics.setEnabled(false)
  })

  it('is off by default, and says what it does', () => {
    render(<PlaybackDiagnosticsToggle />)
    const toggle = screen.getByRole('checkbox', {
      name: 'menu.personal.options.playbackDiagnostics.name',
    })
    expect(toggle).not.toBeChecked()
    expect(toggle).toHaveAccessibleDescription(
      'menu.personal.options.playbackDiagnostics.help',
    )
  })

  it('turns diagnostics on and off, and remembers it on this device', () => {
    render(<PlaybackDiagnosticsToggle />)
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(playbackDiagnostics.isEnabled()).toBe(true)

    cleanup()
    render(<PlaybackDiagnosticsToggle />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(playbackDiagnostics.isEnabled()).toBe(false)
  })
})
