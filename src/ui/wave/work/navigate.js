export function requestRoomNavigation(win, to, via) {
  const detail = { to, from: win.location.hash || '#/', via };
  win.__agentRoomWave?.bus?.emit('room:navigate', detail);
  return detail.handled === true;
}
