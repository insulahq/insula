import { describe, it, expect, vi } from 'vitest';
import {
  renderBulwarkOverrideCss,
  renderRoundcubeOverrideCss,
  reconcileWebmailFeatureCss,
  WEBMAIL_FEATURE_CM_NAME,
  WEBMAIL_FEATURE_CM_NAMESPACE,
  WEBMAIL_FEATURE_CM_BULWARK_KEY,
  WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY,
} from './reconciler.js';

// ─── Mock visibility flags ───────────────────────────────────────
vi.mock('../webmail-settings/service.js', () => ({
  getWebmailFeatureVisibility: vi.fn(),
}));
import { getWebmailFeatureVisibility } from '../webmail-settings/service.js';
const mockedGet = vi.mocked(getWebmailFeatureVisibility);

// ─── CSS rendering ───────────────────────────────────────────────

describe('renderBulwarkOverrideCss', () => {
  it('returns empty string when all features are visible', () => {
    expect(
      renderBulwarkOverrideCss({
        webmailShowContacts: true,
        webmailShowCalendar: true,
        webmailShowFiles: true,
      }),
    ).toBe('');
  });

  it('hides all three features when all flags are false (default)', () => {
    const css = renderBulwarkOverrideCss({
      webmailShowContacts: false,
      webmailShowCalendar: false,
      webmailShowFiles: false,
    });
    expect(css).toContain('a[href$="/contacts"]');
    expect(css).toContain('a[href$="/calendar"]');
    expect(css).toContain('a[href$="/files"]');
    expect(css).toContain('display: none !important');
  });

  it('hides only contacts when calendar+files are enabled', () => {
    const css = renderBulwarkOverrideCss({
      webmailShowContacts: false,
      webmailShowCalendar: true,
      webmailShowFiles: true,
    });
    expect(css).toContain('a[href$="/contacts"]');
    expect(css).not.toContain('a[href$="/calendar"]');
    expect(css).not.toContain('a[href$="/files"]');
  });

  it('uses ends-with selector so locale-prefixed routes are also hidden', () => {
    const css = renderBulwarkOverrideCss({
      webmailShowContacts: false,
      webmailShowCalendar: false,
      webmailShowFiles: false,
    });
    // [href$="/contacts"] matches /contacts AND /en/contacts AND
    // /de-DE/contacts — that's the whole point.
    expect(css).toMatch(/\[href\$="\/contacts"\]/);
  });
});

describe('renderRoundcubeOverrideCss', () => {
  it('returns empty string when contacts is visible', () => {
    expect(renderRoundcubeOverrideCss({ webmailShowContacts: true })).toBe('');
  });

  it('hides Address Book taskbar when contacts is disabled', () => {
    const css = renderRoundcubeOverrideCss({ webmailShowContacts: false });
    expect(css).toContain('a.button.contacts');
    expect(css).toContain('display: none !important');
  });

  it('ignores calendar/files (Roundcube has no such plugins installed)', () => {
    // Calendar / Files plugins aren't installed in our Roundcube image
    // (CI guard rejects them); the renderer doesn't take those flags.
    const css = renderRoundcubeOverrideCss({ webmailShowContacts: false });
    expect(css).not.toMatch(/calendar/i);
    expect(css).not.toMatch(/files/i);
  });
});

// ─── reconcileWebmailFeatureCss ──────────────────────────────────

function makeClients(cmData: Record<string, string> | null) {
  const createCM = vi.fn().mockResolvedValue({});
  const patchCM = vi.fn().mockResolvedValue({});
  const clients = {
    core: {
      readNamespacedConfigMap: vi.fn(async () => {
        if (!cmData) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
        return { metadata: { name: WEBMAIL_FEATURE_CM_NAME, namespace: WEBMAIL_FEATURE_CM_NAMESPACE }, data: cmData };
      }),
      createNamespacedConfigMap: createCM,
      patchNamespacedConfigMap: patchCM,
    },
  } as unknown as Parameters<typeof reconcileWebmailFeatureCss>[1];
  return { clients, createCM, patchCM };
}

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const HIDDEN = { webmailShowContacts: false, webmailShowCalendar: false, webmailShowFiles: false };

describe('reconcileWebmailFeatureCss', () => {
  it('creates the ConfigMap when it is missing', async () => {
    mockedGet.mockResolvedValueOnce(HIDDEN);
    const { clients, createCM, patchCM } = makeClients(null);

    expect(await reconcileWebmailFeatureCss({} as never, clients, noopLog)).toEqual({ cmCreated: true, cmUpdated: false });
    expect(patchCM).not.toHaveBeenCalled();
    const { body } = createCM.mock.calls[0][0] as { body: { data: Record<string, string> } };
    expect(body.data[WEBMAIL_FEATURE_CM_BULWARK_KEY]).toContain('a[href$="/contacts"]');
    expect(body.data[WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY]).toContain('a.button.contacts');
  });

  // Reloader rolls the webmail pods on every write that changes the content.
  it('writes nothing when the content already matches', async () => {
    mockedGet.mockResolvedValueOnce(HIDDEN);
    const { clients, createCM, patchCM } = makeClients({
      [WEBMAIL_FEATURE_CM_BULWARK_KEY]: renderBulwarkOverrideCss(HIDDEN),
      [WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY]: renderRoundcubeOverrideCss(HIDDEN),
    });

    expect(await reconcileWebmailFeatureCss({} as never, clients, noopLog)).toEqual({ cmCreated: false, cmUpdated: false });
    expect(createCM).not.toHaveBeenCalled();
    expect(patchCM).not.toHaveBeenCalled();
  });

  it('writes both files when a flag changes the content', async () => {
    mockedGet.mockResolvedValueOnce(HIDDEN);
    const { clients, createCM, patchCM } = makeClients({
      [WEBMAIL_FEATURE_CM_BULWARK_KEY]: '',
      [WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY]: '',
    });

    expect(await reconcileWebmailFeatureCss({} as never, clients, noopLog)).toEqual({ cmCreated: false, cmUpdated: true });
    expect(createCM).not.toHaveBeenCalled();
    const { body } = patchCM.mock.calls[0][0] as { body: { data: Record<string, string> } };
    expect(Object.keys(body.data).sort()).toEqual([WEBMAIL_FEATURE_CM_BULWARK_KEY, WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY].sort());
  });
});
