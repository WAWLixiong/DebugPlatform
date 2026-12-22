export interface ObserveLayout {
  scale: number;
  stageWidth: number;
  stageHeight: number;
}

/**
 * Read-only observation must keep the remote terminal's dimensions (observe
 * mode never resizes the remote PTY). Fit the whole remote width into the
 * viewer by scaling uniformly, and let the outer container scroll vertically
 * when the remote screen is taller than the dialog.
 */
export function computeObserveLayout(
  remoteWidth: number,
  remoteHeight: number,
  containerWidth: number,
  _containerHeight: number,
): ObserveLayout {
  const safeWidth = Math.max(1, remoteWidth);
  const safeHeight = Math.max(1, remoteHeight);
  const availableWidth = containerWidth > 0 ? containerWidth : safeWidth;
  const scale = availableWidth < safeWidth ? availableWidth / safeWidth : 1;
  return {
    scale,
    stageWidth: Math.max(1, Math.round(safeWidth * scale)),
    stageHeight: Math.max(1, Math.round(safeHeight * scale)),
  };
}
