// Two loops share a bridge; the small opening keeps the silhouette distinct at favicon size.
const circuit = "M122 60 C107 37 82 24 57 37 C28 52 27 92 54 109 C79 125 104 111 128 80 C152 49 177 35 202 51 C229 68 228 108 199 123 C174 136 149 123 134 100";

export function MobiusMark({ size = 36, flowing = false }: { size?: number; flowing?: boolean }) {
  return <svg className={`mobius-mark ${flowing ? "is-flowing" : ""}`} viewBox="16 16 224 128" width={size} height={size} aria-hidden="true">
    <g fill="none" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round">
      <path className="mobius-loop" d={circuit} pathLength={100} stroke="currentColor" />
      {flowing && <g className="mobius-flow">
        {["tail", "body", "lead", "head"].map(layer => <path key={layer} className={`mobius-glint mobius-trail-${layer}`} d={circuit} pathLength={100} />)}
      </g>}
    </g>
  </svg>;
}
