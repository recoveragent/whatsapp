import { describe, expect, it } from 'vitest'

import {
  buttonHandleId,
  buttonLabelFromHandle,
  buttonRoutesFromConfig,
  resolveTemplateResponseStartKey,
  matchesTemplateResponseTrigger,
  parseTemplateResponseConfig,
  summarizeTemplateResponseTrigger,
} from './template-response-trigger'

const tap = (over: Partial<{ template_name: string | null; reply_id: string; reply_title: string }> = {}) => ({
  template_name: 'promo_offer',
  reply_id: 'Call me now',
  reply_title: 'Call me now',
  ...over,
})

describe('matchesTemplateResponseTrigger', () => {
  it('matches the selected button on the selected template', () => {
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'promo_offer', buttons: ['Call me now'] },
        tap(),
      ),
    ).toBe(true)
  })

  it('is case-insensitive and trims labels', () => {
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'Promo_Offer', buttons: ['  call ME now '] },
        tap(),
      ),
    ).toBe(true)
  })

  it('does not match a different button', () => {
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'promo_offer', buttons: ['Not interested'] },
        tap(),
      ),
    ).toBe(false)
  })

  it('does not match the same label on another template', () => {
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'other_template', buttons: ['Call me now'] },
        tap(),
      ),
    ).toBe(false)
  })

  it('treats an empty button list as any button on the template', () => {
    expect(
      matchesTemplateResponseTrigger({ template_name: 'promo_offer', buttons: [] }, tap()),
    ).toBe(true)
  })

  it('falls back to the label when the template could not be resolved', () => {
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'promo_offer', buttons: ['Call me now'] },
        tap({ template_name: null }),
      ),
    ).toBe(true)
    // "any button" can't be checked without knowing the template.
    expect(
      matchesTemplateResponseTrigger(
        { template_name: 'promo_offer', buttons: [] },
        tap({ template_name: null }),
      ),
    ).toBe(false)
  })

  it('never matches without a template configured', () => {
    expect(matchesTemplateResponseTrigger({ buttons: ['Call me now'] }, tap())).toBe(false)
  })
})

describe('parse / summarize', () => {
  it('drops blank and duplicate buttons', () => {
    expect(
      parseTemplateResponseConfig({ template_name: ' t ', buttons: ['a', ' ', 'a', 3] }),
    ).toEqual({ template_name: 't', template_language: undefined, buttons: ['a'] })
  })

  it('summarizes', () => {
    expect(summarizeTemplateResponseTrigger({})).toBe('Pick a template')
    expect(summarizeTemplateResponseTrigger({ template_name: 't', buttons: [] })).toBe(
      't · any button',
    )
    expect(summarizeTemplateResponseTrigger({ template_name: 't', buttons: ['Yes'] })).toBe(
      't · Yes',
    )
  })
})

describe('per-button branches', () => {
  const config = {
    template_name: 'lead_reactivation',
    buttons: ['Start Free Trial', 'Book a demo call'],
    button_routes: { 'Start Free Trial': 'trial_reply', 'Book a demo call': 'demo_reply' },
  }

  it('round-trips handle ids', () => {
    expect(buttonLabelFromHandle(buttonHandleId('Book a demo call'))).toBe('Book a demo call')
    expect(buttonLabelFromHandle('shipment:delivered')).toBeNull()
  })

  it('starts each button on its own node', () => {
    const start = (label: string) =>
      resolveTemplateResponseStartKey({
        entry_node_id: 'trial_reply',
        trigger_config: config,
        reply_id: label,
        reply_title: label,
      })
    expect(start('Start Free Trial')).toBe('trial_reply')
    expect(start('book a demo call')).toBe('demo_reply')
  })

  it('falls back to the entry node for an unrouted button', () => {
    expect(
      resolveTemplateResponseStartKey({
        entry_node_id: 'shared',
        trigger_config: { template_name: 't', buttons: [] },
        reply_id: 'Yes',
        reply_title: 'Yes',
      }),
    ).toBe('shared')
  })

  it('ignores malformed routes', () => {
    expect(buttonRoutesFromConfig({ button_routes: { a: '', b: 3, ' c ': 'n' } })).toEqual({ c: 'n' })
  })
})
