import { readFileSync } from 'node:fs';
import manifest from '../package.json' with { type: 'json' };

// Unstamped source checkouts can report their version but have no package digest.
function stampedHash() {
  try {
    const build = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
    if (build.version === manifest.version && typeof build.contentSha256 === 'string' && /^[0-9a-f]{64}$/.test(build.contentSha256)) return build.contentSha256;
  } catch { /* The optional build stamp must not prevent plugin startup. */ }
  return null;
}

export function packageStatus(config) {
  const { recallEngine, recallChannel, recallAssembly, recallNudge, recallGapSignals,
    reviewDream, reviewRelief, toolRegistration, sessionBridge, searchEpisodeNotes,
    recallTiers, recallRareTerms, recallDiagnostics, sleepEnabled } = config;
  return { version: manifest.version, contentSha256: stampedHash(), recallEngine, recallChannel,
    recallAssembly, recallNudge, recallGapSignals, reviewDream, reviewRelief, toolRegistration,
    sessionBridge, searchEpisodeNotes, recallTiers, recallRareTerms, recallDiagnostics, sleepEnabled };
}
