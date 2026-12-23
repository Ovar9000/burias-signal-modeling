/** Shown in place of the map when this browser cannot draw it, or when its graphics keep crashing. */
export function MapUnavailable({ stopped }: { stopped: boolean }) {
  return (
    <div className="fixed inset-0 z-10 flex items-center justify-center p-6">
      <div role="alert" className="instrument-surface-strong max-w-[380px] p-5 text-[14px] leading-relaxed">
        <h2 className="text-[16px] font-semibold">
          {stopped ? 'The 3D map stopped working' : 'This browser cannot show the 3D map'}
        </h2>
        <p className="mt-2 text-[var(--ink-secondary)]">
          {stopped
            ? 'The graphics on this device ran out of room. Close other tabs or programs, then load the map again.'
            : 'Try the latest Chrome, Edge, Firefox or Safari. If you already use one of these, 3D graphics (WebGL) may be turned off in its settings.'}
        </p>
        <button
          type="button"
          className="mt-4 rounded-lg border border-[var(--glass-border-strong)] bg-[var(--glass-surface)] px-4 py-2 font-medium hover:bg-[var(--glass-surface-hover)]"
          onClick={() => window.location.reload()}
        >
          Load the map again
        </button>
      </div>
    </div>
  );
}
