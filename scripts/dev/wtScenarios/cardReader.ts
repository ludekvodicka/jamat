import { RemoteUiScenarios, type WorkspaceCdp } from '../../smoke/remoteUiScenarios.js'

export interface CardPressSnapshot {
  readonly id: string
  readonly label: string
}

export interface CardSnapshot {
  readonly state: string
  readonly who: string
  readonly title: string
  readonly happened: string
  readonly why: string
  readonly detailsLabel: string | null
  readonly primary: CardPressSnapshot | null
  readonly alternatives: readonly CardPressSnapshot[]
  readonly more: readonly CardPressSnapshot[]
}

export interface TreeChipSnapshot {
  readonly found: boolean
  readonly text: string
  readonly hasRedAttention: boolean
  readonly primaryLabel: string | null
}

/**
 * Seam `cdp-card-reader`: reads `data-wt-card*` and `data-wt-press*` DOM attributes over CDP without text parsing.
 */
export class CardReader {
  static async openSession(cdp: WorkspaceCdp, sessionId: string): Promise<void> {
    await cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`)
    await RemoteUiScenarios.until(async () => {
      const hasCard = await cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('[data-wt-card]')).some((el) => el.getBoundingClientRect().height > 0)`)
      if (hasCard) return true
      await cdp.evaluate(`(() => {
        const backBtn = Array.from(document.querySelectorAll('.session-actions__review button')).find((b) =>
          b.getBoundingClientRect().height > 0 && !b.disabled && (b.textContent || '').trim() === 'Back to Session actions');
        if (backBtn) { backBtn.click(); return; }
        const collapsed = Array.from(document.querySelectorAll('.session-actions__heading')).find((b) =>
          b.getBoundingClientRect().height > 0 && b.getAttribute('aria-expanded') === 'false');
        if (collapsed) { collapsed.click(); return; }
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
        if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); return; }
        const actionsBtn = Array.from(document.querySelectorAll('.jamat-session-toolbar__button')).find((b) =>
          b.getBoundingClientRect().height > 0 && !b.disabled && b.getAttribute('aria-pressed') === 'false'
          && (b.textContent || '').trim() === 'Actions');
        if (actionsBtn) { actionsBtn.click(); return; }
      })()`)
      return cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('[data-wt-card]')).some((el) => el.getBoundingClientRect().height > 0)`)
    }, `Visible state card for session ${sessionId}`, 30_000)
  }

  static async openReview(cdp: WorkspaceCdp, sessionId: string): Promise<void> {
    await cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`)
    await RemoteUiScenarios.until(async () => {
      const visibleReview = await cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('.session-actions__review')).some((el) => el.getBoundingClientRect().height > 0)`)
      if (visibleReview) return true
      await cdp.evaluate(`(() => {
        const reviewBtn = Array.from(document.querySelectorAll('[data-wt-press="primary"][data-wt-press-id="review-publish"]')).find((b) =>
          b.getBoundingClientRect().height > 0 && !b.disabled);
        if (reviewBtn) { reviewBtn.click(); return; }
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
        if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); return; }
        const actionsBtn = Array.from(document.querySelectorAll('.jamat-session-toolbar__button')).find((b) =>
          b.getBoundingClientRect().height > 0 && !b.disabled && b.getAttribute('aria-pressed') === 'false'
          && (b.textContent || '').trim() === 'Actions');
        if (actionsBtn) { actionsBtn.click(); return; }
      })()`)
      return cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('.session-actions__review')).some((el) => el.getBoundingClientRect().height > 0)`)
    }, `Visible review pane for session ${sessionId}`, 30_000)
  }

  static async waitForCard(cdp: WorkspaceCdp, expectedState?: string, timeoutMs = 30_000): Promise<CardSnapshot> {
    let lastSeen: string | null = null
    try {
      await RemoteUiScenarios.until(async () => {
        const current = await cdp.evaluate<string | null>(`(() => {
          const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
          return card ? card.getAttribute('data-wt-card') : null;
        })()`)
        lastSeen = current
        if (current === null) return false
        return expectedState === undefined || current === expectedState
      }, expectedState === undefined ? 'Visible state card' : `State card ${expectedState}`, timeoutMs)
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)} (last visible card: ${lastSeen ?? 'none'})`)
    }
    return CardReader.read(cdp)
  }

  static async read(cdp: WorkspaceCdp): Promise<CardSnapshot> {
    const base = await cdp.evaluate<Omit<CardSnapshot, 'more'> & { hasMore: boolean }>(`(() => {
      const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
      if (!card) throw new Error('No visible [data-wt-card] element');
      const text = (selector) => (card.querySelector(selector)?.textContent ?? '').trim();
      const pressOf = (el) => ({ id: el.getAttribute('data-wt-press-id') ?? '', label: (el.querySelector('span:last-child')?.textContent ?? el.textContent ?? '').trim() });
      const primaryEl = card.querySelector('[data-wt-press="primary"]');
      const alternatives = Array.from(card.querySelectorAll('[data-wt-press="alternative"]')).map(pressOf);
      const detailsEl = card.querySelector('.state-card__details-toggle');
      const moreToggle = card.querySelector('[data-wt-press="more-toggle"]');
      return {
        state: card.getAttribute('data-wt-card') ?? '',
        who: text('[data-wt-card-who]'),
        title: text('.state-card__title'),
        happened: text('[data-wt-card-happened]'),
        why: text('[data-wt-card-why]'),
        detailsLabel: detailsEl ? (detailsEl.textContent ?? '').trim() : null,
        primary: primaryEl ? pressOf(primaryEl) : null,
        alternatives,
        hasMore: moreToggle !== null,
      };
    })()`)

    let more: CardPressSnapshot[] = []
    if (base.hasMore) {
      more = await cdp.evaluate<CardPressSnapshot[]>(`(async () => {
        const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
        if (!card) return [];
        const toggle = card.querySelector('[data-wt-press="more-toggle"]');
        if (!toggle) return [];
        const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
        if (!wasOpen) {
          toggle.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        const items = Array.from(card.querySelectorAll('[data-wt-press="more"]')).map((el) => ({
          id: el.getAttribute('data-wt-press-id') ?? '',
          label: (el.querySelector('span:first-child')?.textContent ?? el.textContent ?? '').trim(),
        }));
        if (!wasOpen) {
          toggle.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        return items;
      })()`)
    }

    return {
      state: base.state,
      who: base.who,
      title: base.title,
      happened: base.happened,
      why: base.why,
      detailsLabel: base.detailsLabel,
      primary: base.primary,
      alternatives: base.alternatives,
      more,
    }
  }

  /** Waits until the session tree no longer shows the row of the session. */
  static async waitForRowGone(cdp: WorkspaceCdp, sessionId: string, timeoutMs = 30_000): Promise<void> {
    await RemoteUiScenarios.until(async () => !(await CardReader.readChip(cdp, sessionId)).found,
      `Session row ${sessionId} gone`, timeoutMs)
  }

  static async readChip(cdp: WorkspaceCdp, sessionId: string): Promise<TreeChipSnapshot> {
    return cdp.evaluate<TreeChipSnapshot>(`(() => {
      const row = document.querySelector('[data-session=${JSON.stringify(sessionId)}]');
      if (!row) return { found: false, text: '', hasRedAttention: false, primaryLabel: null };
      const chip = row.querySelector('.jamat-sessions__wt-chip, .jamat-sessions__badge, [data-wt-chip]');
      const attention = row.querySelector('[data-signal="attention"], .signal-glyph--attention, .jamat-sessions__attention-mark');
      const text = (chip?.textContent ?? row.textContent ?? '').trim();
      const hasBang = attention !== null || Array.from(row.querySelectorAll('span, svg')).some((el) => (el.getAttribute('aria-label') ?? '').toLowerCase().includes('attention') || (el.textContent ?? '').trim() === '!');
      const primary = row.querySelector('button[data-wt-chip-primary], .jamat-sessions__action');
      return {
        found: true,
        text,
        hasRedAttention: hasBang,
        primaryLabel: primary ? (primary.textContent ?? '').trim() : null,
      };
    })()`)
  }
}
