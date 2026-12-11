import { useState } from "react";
import { ActiveShares, ShareHistory } from "../components/ShareTerminal";
import { AppPage } from "../components/primitives";
import { useStore } from "../store";

/** Every terminal share in one place: live links (extend, revoke), sessions still restricted after sharing
 *  (rebuild) and the history of ended shares. Creating a share stays on the session (Sessions page). */
export function Sharing() {
  const { live, refresh } = useStore();
  const [version, setVersion] = useState(0);
  const changed = async () => { await refresh(); setVersion((v) => v + 1); };
  return (
    <AppPage title="Sharing" sub="Terminal links you gave out, and how they ended.">
      <ActiveShares sessions={live?.sessions ?? []} version={version} onChanged={changed} alwaysShow />
      <ShareHistory version={version} />
    </AppPage>
  );
}
