import * as m from "@shared/i18n/messages.generated";
import type { ProviderView } from "@shared/providers";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AuthMethodChoice, asksFirst, ProviderChips } from "./ConnectChips";

/**
 * Intent: the captain's ask to run Jcode with Claude agents - the Claude and Grok
 * rows offer a Jcode choice beside today's sign-in, and no other row does.
 */

const row = (id: string, name: string, alsoOn?: ProviderView["alsoOn"]): ProviderView => ({
  id,
  name,
  tier: "subscription",
  authTypes: ["oauth"],
  connected: false,
  billedPerToken: false,
  ...(alsoOn ? { alsoOn } : {}),
});

const choice = (provider: ProviderView) =>
  renderToStaticMarkup(
    <AuthMethodChoice provider={provider} onPick={() => {}} onCancel={() => {}} />,
  );

describe("the connect step on a row Jcode also signs in", () => {
  it("asks first on a one-method row only when Jcode is offered beside it", () => {
    expect(asksFirst(row("anthropic-claude", "Claude", ["jcode"]))).toBe(true);
    expect(asksFirst(row("xai", "Grok", ["jcode"]))).toBe(true);
    expect(asksFirst(row("anthropic-claude", "Claude"))).toBe(false);
  });

  it("keeps today's sign-in and adds Jcode's sign-in and key choices", () => {
    const html = choice(row("anthropic-claude", "Claude", ["jcode"]));
    expect(html).toContain(m.accountsConnectBrowser());
    expect(html).toContain('data-connect-jcode="oauth"');
    expect(html).toContain(m.accountsConnectJcodeSignIn());
    expect(html).toContain('data-connect-jcode="api_key"');
    expect(html).toContain(m.accountsConnectJcodeKey());
  });

  it("offers no API key of today's own on a row that has only a browser sign-in", () => {
    expect(choice(row("xai", "Grok", ["jcode"]))).not.toContain(">API key<");
  });

  it("shows no Jcode choice on a row nothing else signs in", () => {
    const html = choice({ ...row("openai-codex", "Codex"), authTypes: ["oauth", "api_key"] });
    expect(html).not.toContain("data-connect-jcode");
  });

  it("keeps Jcode's choices and drops today's sign-in when Claude Code is missing", () => {
    const html = choice({ ...row("anthropic-claude", "Claude", ["jcode"]), authTypes: [] });
    expect(html).not.toContain(m.accountsConnectBrowser());
    expect(html).toContain('data-connect-jcode="oauth"');
    expect(html).toContain('data-connect-jcode="api_key"');
  });

  it("leaves the Claude chip pressable when Claude Code is missing but Jcode signs in", () => {
    const missing: ProviderView = {
      ...row("anthropic-claude", "Claude", ["jcode"]),
      authTypes: [],
      unavailable: { note: "Install Claude Code", detail: "Claude Code is not installed" },
    };
    const render = (provider: ProviderView) =>
      renderToStaticMarkup(
        <ProviderChips
          providers={[provider]}
          accounts={[]}
          busyProviderId={null}
          onConnect={() => {}}
          variant="stage"
        />,
      );
    const button = (html: string) =>
      html.match(/<button[^>]*data-connect-provider="anthropic-claude"[^>]*>/)?.[0];
    expect(button(render(missing))).not.toContain('aria-disabled="true"');
    const { alsoOn: _also, ...without } = missing;
    expect(button(render(without))).toContain('aria-disabled="true"');
  });
});
