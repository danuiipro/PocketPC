export const remoteIdleMs=30*60_000;
// Neither unattended background polling nor an idle foreground tab should renew a remote session.
export function remoteSessionAction(now,lastInteraction,hidden){
  if(!Number.isFinite(now)||!Number.isFinite(lastInteraction)||now<lastInteraction||now-lastInteraction>=remoteIdleMs)
    return 'lock';
  return hidden?'pause':'poll';
}

// Back off after a failed request, then resume normal refresh after success.
export function reconnectDelay(failures){
  return failures>0?Math.min(30_000,1800*2**Math.min(5,Math.max(0,failures-1))):0;
}
