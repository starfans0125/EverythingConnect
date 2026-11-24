// Exact Tangent-Merged Center-Piercing E-C geometry (256x256 Possibility / OAA family grid).
// Keep in sync with apps/desktop/scripts/brand-icon.mjs.
const paths = [
  "M205.33 165.73A60 60 0 0 1 158.67 188L50.67 188L50.67 68L158.67 68A60 60 0 0 1 205.33 90.27",
  "M50.67 128L174.67 128",
  "M158.67 188A60 60 0 0 1 101.66 146.68",
  "M101.66 109.32A60 60 0 0 1 158.67 68",
];

// Outer silhouette & center bridge carry the subtle Tiffany Tide pulse when calls flow.
const flowPaths = [paths[0], paths[1]];

export function MobiusMark({ size = 32, flowing = false }: { size?: number; flowing?: boolean }) {
  const strokeWidth = size <= 40 ? 12 : 9;
  return (
    <svg
      className={`mobius-mark ${flowing ? "is-flowing" : ""}`}
      viewBox="34 54 186 148"
      width={size}
      height={Math.round(size * (148 / 186))}
      aria-hidden="true"
    >
      <g fill="none" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
        {paths.map((d, index) => (
          <path key={index} className="mobius-loop" d={d} pathLength={100} stroke="currentColor" />
        ))}
        {flowing && (
          <g className="mobius-flow">
            {flowPaths.map((d, pIndex) =>
              ["tail", "body", "lead", "head"].map(layer => (
                <path
                  key={`${pIndex}:${layer}`}
                  className={`mobius-glint mobius-trail-${layer}`}
                  d={d}
                  pathLength={100}
                />
              )),
            )}
          </g>
        )}
      </g>
    </svg>
  );
}
