type ConnectionStats = { route?: string; rttMs?: number; phoneRelayProtocol?: string };

export function connectionStats(report: RTCStatsReport): ConnectionStats {
  let selected: string | undefined;
  const nominated: RTCIceCandidatePairStats[] = [];
  report.forEach((row) => {
    if (row.type === 'transport' && row.selectedCandidatePairId) selected = row.selectedCandidatePairId;
    if (row.type === 'candidate-pair' && row.nominated && row.state === 'succeeded') nominated.push(row);
  });
  const pair = selected ? report.get(selected) : nominated.length === 1 ? nominated[0] : undefined;
  if (pair?.type !== 'candidate-pair' || pair.state !== 'succeeded') return {};
  const localCandidate = report.get(pair.localCandidateId);
  const local = localCandidate?.candidateType;
  const remote = report.get(pair.remoteCandidateId)?.candidateType;
  const seconds = pair.currentRoundTripTime;
  return {
    ...(local === 'relay' && ['tcp', 'tls', 'udp'].includes(localCandidate.relayProtocol)
      ? { phoneRelayProtocol: localCandidate.relayProtocol.toUpperCase() } : {}),
    route: local && remote ? (local === 'relay' || remote === 'relay' ? 'TURN 中继' : 'WebRTC 直连') : undefined,
    rttMs: typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined,
  };
}

export function watchConnection(peer: RTCPeerConnection, signal: AbortSignal, display: (sample: ConnectionStats) => void) {
  let reading = false;
  async function sample() {
    if (signal.aborted) return;
    if (reading || !['connected', 'completed'].includes(peer.iceConnectionState)) { display({}); return; }
    reading = true;
    let result: ConnectionStats = {};
    try { result = connectionStats(await peer.getStats()); }
    catch { /* A browser may withhold stats while the connection is changing. */ }
    finally { reading = false; }
    if (!signal.aborted) display(['connected', 'completed'].includes(peer.iceConnectionState) ? result : {});
  }
  const timer = window.setInterval(() => void sample(), 2000);
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  void sample();
}
