import { useEffect, useRef, useState } from "react";
import {
  OdinWs,
  odinChannels,
  type OdinWsDenial,
  type OdinWsMessage,
  type OdinWsState,
} from "odin-connect/ws";
import { useOdinContext } from "../OdinContext";
import { TokenSelect } from "../ui/TokenSelect";

type ChannelKind =
  | "tokenTrades"
  | "tokenUpdates"
  | "tokenComments"
  | "allTrades"
  | "btcPrice"
  | "userBalances"
  | "userTrades";

const KINDS: { value: ChannelKind; label: string; needs: "token" | "user" | null }[] = [
  { value: "tokenTrades", label: "Token trades", needs: "token" },
  { value: "tokenUpdates", label: "Token updates", needs: "token" },
  { value: "tokenComments", label: "Token comments", needs: "token" },
  { value: "allTrades", label: "All trades", needs: null },
  { value: "btcPrice", label: "BTC price", needs: null },
  { value: "userBalances", label: "My balances (login)", needs: "user" },
  { value: "userTrades", label: "My trades (login)", needs: "user" },
];

type Subscription = {
  channel: string;
  received: number;
  denial: OdinWsDenial | null;
};

type LogEntry = { id: number; message: OdinWsMessage };

const MAX_LOG = 30;
let nextLogId = 0;

/** JSON with bigints shown as `123n`, so the exact amounts are visible. */
const show = (value: unknown) =>
  JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? `${v}n` : v), 2);

export function LiveData() {
  const { connectedUser, tokens } = useOdinContext();
  // One connection for the whole page. Same env as the OdinConnect instance,
  // so a logged-in user's token works here too. Created in an effect (not
  // useState) so React's dev double-mount closes the first one cleanly.
  const [ws, setWs] = useState<OdinWs | null>(null);
  const [state, setState] = useState<OdinWsState>("idle");
  const [kind, setKind] = useState<ChannelKind>("tokenTrades");
  const [tokenId, setTokenId] = useState("");
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Unsubscribe functions by channel. A ref, not `subs`, so two quick clicks
  // can't subscribe the same channel twice from a stale render.
  const active = useRef(new Map<string, () => void>());

  useEffect(() => {
    const instance = new OdinWs({ env: "dev" });
    const offState = instance.onStateChange(setState);
    setWs(instance);
    return () => {
      offState();
      instance.close();
      active.current.clear();
      setSubs([]);
    };
  }, []);

  // Log in: the token is widened in place (owner channels become grantable).
  // Log out / switch user: the SDK reconnects so no old channel stays open.
  useEffect(() => {
    ws?.setUser(connectedUser);
  }, [ws, connectedUser]);

  const selectedToken = tokenId || tokens[0]?.id || "";
  const needs = KINDS.find((k) => k.value === kind)?.needs;

  const channelFor = (): string => {
    switch (kind) {
      case "tokenTrades":
        return odinChannels.tokenTrades(selectedToken);
      case "tokenUpdates":
        return odinChannels.tokenUpdates(selectedToken);
      case "tokenComments":
        return odinChannels.tokenComments(selectedToken);
      case "allTrades":
        return odinChannels.allTrades();
      case "btcPrice":
        return odinChannels.btcPrice();
      case "userBalances":
      case "userTrades":
        if (!connectedUser) throw new Error("Connect first: this is the user's own channel");
        return kind === "userBalances"
          ? odinChannels.userBalances(connectedUser.principal)
          : odinChannels.userTrades(connectedUser.principal);
    }
  };

  const handleSubscribe = () => {
    if (!ws) return;
    setError(null);
    let channel: string;
    try {
      channel = channelFor();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (active.current.has(channel)) return;

    const unsubscribe = ws.subscribe(
      channel,
      (message) => {
        setSubs((list) =>
          list.map((s) => (s.channel === channel ? { ...s, received: s.received + 1 } : s))
        );
        setLog((entries) =>
          [{ id: nextLogId++, message }, ...entries].slice(0, MAX_LOG)
        );
      },
      {
        // Refused by the token (e.g. UNAUTHORIZED while logged out) or
        // dropped by the gateway's subscription_ack
        onDenied: (denial) =>
          setSubs((list) =>
            list.map((s) => (s.channel === channel ? { ...s, denial } : s))
          ),
      }
    );
    active.current.set(channel, unsubscribe);
    setSubs((list) => [...list, { channel, received: 0, denial: null }]);
  };

  const handleUnsubscribe = (channel: string) => {
    active.current.get(channel)?.();
    active.current.delete(channel);
    setSubs((list) => list.filter((s) => s.channel !== channel));
  };

  return (
    <div className="trade-form">
      <div>
        Connection: <strong>{state}</strong>
        {connectedUser ? " (logged in)" : " (anonymous)"}
      </div>
      <div className="form-group">
        <label htmlFor="ws-kind">Channel</label>
        <select
          id="ws-kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as ChannelKind)}
        >
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
      {needs === "token" && (
        <div className="form-group">
          <label htmlFor="ws-token">Token</label>
          <TokenSelect
            id="ws-token"
            tokens={tokens}
            value={selectedToken}
            onChange={setTokenId}
          />
        </div>
      )}
      <button onClick={handleSubscribe} disabled={!ws || state === "closed"}>
        Subscribe
      </button>
      {error && <div className="result">{error}</div>}
      {subs.length > 0 && (
        <table>
          <tbody>
            {subs.map((s) => (
              <tr key={s.channel}>
                <td>{s.channel}</td>
                <td className="number">
                  {s.denial ? `denied: ${s.denial.code}` : `${s.received} received`}
                </td>
                <td>
                  <button onClick={() => handleUnsubscribe(s.channel)}>×</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <pre className="object-result">
        {log.length === 0
          ? "Messages appear here, newest first. Amounts are bigint (shown as 123n)."
          : log.map((entry) => show(entry.message)).join("\n\n")}
      </pre>
    </div>
  );
}
