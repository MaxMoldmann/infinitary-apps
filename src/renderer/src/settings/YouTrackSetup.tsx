import * as m from "@shared/i18n/messages.generated";
import type { IntegrationsView, IntegrationView } from "@shared/integrations";
import { youTrackBase, youTrackTokenPage } from "@shared/youtrack";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button, Input } from "../design";

const HINT = { fontSize: "var(--text-sm)", color: "var(--fg-3)" } as const;

const openPage = (url: string) => void window.infinitary.app.openExternal(url);

const sayWhy = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

/**
 * YouTrack's setup (docs/integrations.md, "YouTrack"): the person gives
 * their instance's address, makes a permanent token in their YouTrack
 * profile and pastes it. The token goes only to the home, into Secrets and
 * to that instance; Connect asks the instance who the token is before
 * anything is kept, so a wrong address or a refused token is said here and
 * leaves no row.
 */
export function YouTrackSetup({
  preset,
  onAdded,
  onDone,
}: {
  /** What a card's link filled in; the person can change either. */
  preset: { name?: string; address?: string };
  onAdded: (id: string, view: IntegrationsView) => void;
  onDone: () => void;
}) {
  const ids = useId();
  const box = useRef<HTMLFormElement>(null);
  const [address, setAddress] = useState(preset.address ?? "");
  const [name, setName] = useState(preset.name ?? "");
  const [token, setToken] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    box.current?.focus();
  }, []);
  const base = youTrackBase(address);
  const ready = base !== undefined && token.trim() !== "" && !connecting;

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setConnecting(true);
    setProblem("");
    try {
      const added = await window.infinitary.integrations.youtrack({
        ask: "add",
        address,
        token,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      setToken("");
      if (added.id) onAdded(added.id, added.view);
    } catch (caught) {
      setProblem(sayWhy(caught));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="fm-connect-aside fm-forges-aside">
      <form
        ref={box}
        tabIndex={-1}
        className="fm-integrations-notice"
        data-integration-youtrack-setup=""
        aria-labelledby={`${ids}-title`}
        onSubmit={(event) => void connect(event)}
      >
        <div id={`${ids}-title`} className="fm-integrations-notice-title">
          {m.integrationsYouTrackSetupTitle()}
        </div>
        <p className="fm-integrations-notice-lead">{m.integrationsYouTrackSetupLead()}</p>
        <div className="fm-forges-field">
          <label htmlFor={`${ids}-address`}>{m.integrationsYouTrackAddressField()}</label>
          <Input
            mono
            id={`${ids}-address`}
            value={address}
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            aria-required
            aria-describedby={`${ids}-address-hint`}
            disabled={connecting}
            data-integration-youtrack-address=""
            onChange={(event) => setAddress(event.target.value)}
          />
          <span id={`${ids}-address-hint`} style={HINT}>
            {m.integrationsYouTrackAddressHint()}
          </span>
        </div>
        <ol className="fm-integrations-setup-steps">
          <li>
            <p>{m.integrationsYouTrackStepProfile()}</p>
            <div className="fm-forges-aside-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={base === undefined}
                data-integration-youtrack-profile=""
                onClick={() => base && openPage(youTrackTokenPage(base))}
              >
                {m.integrationsYouTrackOpenProfile()}
              </Button>
            </div>
          </li>
        </ol>
        <div className="fm-forges-field">
          <label htmlFor={`${ids}-token`}>{m.integrationsYouTrackTokenField()}</label>
          <Input
            mono
            id={`${ids}-token`}
            type="password"
            value={token}
            autoComplete="off"
            spellCheck={false}
            aria-required
            aria-describedby={`${ids}-stays`}
            disabled={connecting}
            data-integration-youtrack-token=""
            onChange={(event) => setToken(event.target.value)}
          />
          <span id={`${ids}-stays`} style={HINT}>
            {m.integrationsYouTrackSetupStays()}
          </span>
        </div>
        <div className="fm-forges-field">
          <label htmlFor={`${ids}-name`}>{m.integrationsYouTrackNameField()}</label>
          <Input
            id={`${ids}-name`}
            value={name}
            autoComplete="off"
            disabled={connecting}
            data-integration-youtrack-name=""
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <span
          role="alert"
          data-integration-youtrack-problem=""
          className="fm-integrations-setup-problem"
        >
          {problem}
        </span>
        <div className="fm-forges-aside-actions">
          <Button
            type="submit"
            variant="primary"
            size="sm"
            pending={connecting}
            pendingLabel={m.integrationsSlackSetupConnecting()}
            disabled={!ready}
          >
            {m.integrationsSlackSetupConnect()}
          </Button>
          <Button variant="ghost" size="sm" disabled={connecting} onClick={onDone}>
            {m.integrationsSignInCancel()}
          </Button>
        </div>
      </form>
    </div>
  );
}

/**
 * What a YouTrack row adds under itself in Settings: once YouTrack refused
 * its token, a field for a new one, since nothing is sent until it is
 * pasted; Sign in again keeps it and ends every earlier Always allow.
 */
export function YouTrackRowDetail({
  integration,
  onView,
}: {
  integration: IntegrationView;
  onView: (view: IntegrationsView) => void;
}) {
  const ids = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (!integration.youtrack || integration.health !== "needs_reauth") return null;
  const keepToken = async () => {
    setBusy(true);
    setProblem("");
    try {
      const kept = await window.infinitary.integrations.youtrack({
        ask: "token",
        id: integration.id,
        token,
      });
      onView(kept.view);
      setToken("");
    } catch (caught) {
      setProblem(sayWhy(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="fm-integrations-renamed fm-integrations-notice-group"
      data-integration-youtrack-row={integration.id}
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim() && !busy) void keepToken();
      }}
    >
      <p style={{ margin: 0 }}>{m.integrationsYouTrackSignedOut()}</p>
      <div className="fm-forges-field">
        <label htmlFor={`${ids}-token`}>{m.integrationsYouTrackNewToken()}</label>
        <Input
          mono
          id={`${ids}-token`}
          type="password"
          value={token}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          data-integration-youtrack-new-token={integration.id}
          onChange={(event) => setToken(event.target.value)}
        />
      </div>
      <div className="fm-forges-aside-actions">
        <Button type="submit" variant="secondary" size="sm" pending={busy} disabled={!token.trim()}>
          {m.integrationsYouTrackSignInAgain()}
        </Button>
      </div>
      <span role="alert" className="fm-integrations-setup-problem">
        {problem}
      </span>
    </form>
  );
}
