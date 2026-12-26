/**
 * The GitRepos cat: an original drawing in our three colours. From the logo it has the white head, the
 * orbit ring (its tail), the star and the gradient, but not the logo's silhouette, which is close to
 * GitHub's own trademarked cat.
 */
import type { Mouth } from "../lipsync";

export type Gesture = "rest" | "point" | "wave" | "surprised";
const K = "#07070B";
const W = "#FAFAFA";

/** Mouth centre is (300, 332). Every open shape is clipped so teeth and tongue stay inside it. */
const OPEN: Record<Exclude<Mouth, "A" | "G" | "X">, { d: string; top?: number; bottom?: number; tongue?: number; raised?: boolean }> = {
  B: { d: "M256 326 Q300 318 344 326 Q346 350 300 352 Q254 350 256 326Z", top: 14, bottom: 14 },
  C: { d: "M252 322 Q300 314 348 322 Q350 368 300 370 Q250 368 252 322Z", top: 11, tongue: 366 },
  D: { d: "M246 318 Q300 308 354 318 Q356 388 300 390 Q244 388 246 318Z", top: 13, tongue: 380 },
  E: { d: "M266 322 Q300 312 334 322 Q342 364 300 368 Q258 364 266 322Z", tongue: 366 },
  F: { d: "M300 320 C318 320 322 332 322 340 C322 352 314 358 300 358 C286 358 278 352 278 340 C278 332 282 320 300 320Z" },
  H: { d: "M252 320 Q300 311 348 320 Q350 374 300 376 Q250 374 252 320Z", top: 11, raised: true },
};
function MouthShape({ m, id }: { m: Mouth; id: string }) {
  const line = { fill: "none", stroke: K, strokeWidth: 8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (m === "X") return <path d="M256 322 Q278 350 300 326 Q322 350 344 322" {...line} />;
  if (m === "A") return <path d="M260 336 Q300 346 340 336" {...line} strokeWidth={10} />;
  if (m === "G") return (<g>
    <path d="M254 324 Q300 316 346 324 L340 344 Q300 350 260 344Z" fill={W} stroke={K} strokeWidth={7} strokeLinejoin="round" />
    <path d="M300 320V346M278 321V345M322 321V345" stroke={K} strokeWidth={4} />
    <path d="M262 352 Q300 368 338 352" {...line} /></g>);
  const o = OPEN[m];
  return (<g>
    <clipPath id={`m${id}`}><path d={o.d} /></clipPath>
    <path d={o.d} fill={K} />
    <g clipPath={`url(#m${id})`}>
      {o.tongue ? <ellipse cx={300} cy={o.tongue + 6} rx={34} ry={22} fill="#FD26FE" /> : null}
      {o.raised ? <path d="M270 380 Q272 336 300 334 Q328 336 330 380Z" fill="#FD26FE" /> : null}
      {o.top ? <rect x={240} y={306} width={120} height={8 + o.top} fill={W} /> : null}
      {o.bottom ? <><rect x={240} y={339} width={120} height={20} fill={W} /><path d="M278 310V360M300 310V360M322 310V360" stroke={K} strokeWidth={3} /></> : null}
    </g>
    <path d={o.d} fill="none" stroke={K} strokeWidth={6} />
  </g>);
}
const star = (x: number, y: number, r: number) => `M${x} ${y - r}Q${x + r * .16} ${y - r * .16} ${x + r} ${y}Q${x + r * .16} ${y + r * .16} ${x} ${y + r}Q${x - r * .16} ${y + r * .16} ${x - r} ${y}Q${x - r * .16} ${y - r * .16} ${x} ${y - r}Z`;
const Arm = ({ d }: { d: string }) => <><path d={d} fill="none" stroke={K} strokeWidth={76} strokeLinecap="round" strokeLinejoin="round" /><path d={d} fill="none" stroke={W} strokeWidth={56} strokeLinecap="round" strokeLinejoin="round" /></>;
export interface MascotProps {
  mouth?: Mouth;
  /** 1 open, 0 closed. */
  eyes?: number;
  gesture?: Gesture;
  /** Vertical offset of the idle movement. */
  bob?: number;
  /** Hand angle in degrees. */
  wave?: number;
  look?: number;
  id?: string;
  size?: number;
  /** Points to the left instead of the right. */
  flip?: boolean;
}

export function Mascot({ mouth = "X", eyes = 1, gesture = "rest", bob = 0, wave = 0, look = 0, id = "c", size = 600, flip = false }: MascotProps) {
  const g = `url(#g${id})`;
  const wow = gesture === "surprised";
  const ry = (wow ? 47 : 41) * Math.max(eyes, 0.02);
  const eye = (cx: number) => eyes < 0.12
    ? <path key={cx} d={`M${cx - 32} 236 Q${cx} 258 ${cx + 32} 236`} fill="none" stroke={K} strokeWidth={9} strokeLinecap="round" />
    : <g key={cx}><ellipse cx={cx} cy={236} rx={wow ? 37 : 34} ry={ry} fill={K} />
        <clipPath id={`e${id}${cx}`}><ellipse cx={cx} cy={236} rx={wow ? 37 : 34} ry={ry} /></clipPath>
        <g clipPath={`url(#e${id}${cx})`}><ellipse cx={cx + look} cy={268} rx={27} ry={19} fill={g} /><circle cx={cx + 11 + look} cy={220} r={11} fill={W} /><circle cx={cx - 12 + look} cy={240} r={5} fill={W} /></g></g>;
  return (
    <svg width={size} height={size * 800 / 760} viewBox="-80 0 760 800" style={{ overflow: "visible", transform: flip ? "scaleX(-1)" : undefined }}>
      <defs><linearGradient id={`g${id}`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="600" y2="0"><stop offset="0" stopColor="#049DFF" /><stop offset=".5" stopColor="#612BFB" /><stop offset="1" stopColor="#FD26FE" /></linearGradient></defs>
      <g transform={`translate(0 ${bob})`}>
        {/* orbit tail, far half */}
        <g transform="rotate(-13 300 610)"><path d="M20 610 A280 78 0 0 1 580 610" fill="none" stroke={g} strokeWidth={15} strokeLinecap="round" opacity={.45} /></g>
        {/* body */}
        <path d="M226 380 C196 470 172 560 184 664 C188 716 222 730 300 730 C378 730 412 716 416 664 C428 560 404 470 374 380Z" fill={W} />
        <path d="M300 728V664" stroke={K} strokeWidth={9} strokeLinecap="round" />
        <path d={star(300, 545, 34)} fill={g} />
        {!wow ? <Arm d="M222 462 Q176 520 204 590" /> : null}
        {gesture === "rest" ? <Arm d="M378 462 Q424 520 396 590" /> : null}
        {/* orbit tail, near half, over the body */}
        <g transform="rotate(-13 300 610)"><path d="M20 610 A280 78 0 0 0 580 610" fill="none" stroke={K} strokeWidth={33} /><path d="M20 610 A280 78 0 0 0 580 610" fill="none" stroke={g} strokeWidth={17} strokeLinecap="round" /></g>
        <path d={star(574, 546, 46)} fill={W} stroke={K} strokeWidth={10} paintOrder="stroke" />
        {/* ears */}
        {[0, 1].map((i) => <g key={i} transform={i ? "translate(600 0) scale(-1 1)" : undefined}>
          <path d="M116 206 C98 140 96 78 104 34 C107 18 122 14 134 25 C178 60 214 86 246 122Z" fill={W} />
          <path d="M134 158 C126 124 124 92 128 64 C156 86 178 102 200 122Z" fill={g} />
        </g>)}
        {/* head with cheek tufts */}
        <path d="M300 96 C402 96 486 142 498 232 L532 262 L502 274 L526 306 L488 308 C468 372 392 408 300 408 C208 408 132 372 112 308 L74 306 L98 274 L68 262 L102 232 C114 142 198 96 300 96Z" fill={W} stroke={K} strokeWidth={9} strokeLinejoin="round" paintOrder="stroke" />
        <path d="M282 112 L300 148 L318 112" fill="none" stroke={g} strokeWidth={11} strokeLinecap="round" strokeLinejoin="round" />
        {eye(206)}{eye(394)}
        {wow ? <path d="M172 172 Q204 150 236 168 M364 168 Q396 150 428 172" fill="none" stroke={K} strokeWidth={9} strokeLinecap="round" /> : null}
        <path d="M282 280 Q300 272 318 280 Q316 300 300 304 Q284 300 282 280Z" fill={g} />
        <path d="M120 296 L166 300 M126 326 L168 320 M480 296 L434 300 M474 326 L432 320" stroke={K} strokeWidth={5} strokeLinecap="round" opacity={.55} />
        <MouthShape m={mouth} id={id} />
        {gesture === "point" ? <><Arm d="M380 470 Q470 500 540 424" /><path d="M548 416 L594 352" stroke={K} strokeWidth={42} strokeLinecap="round" /><path d="M540 424 L594 352" stroke={W} strokeWidth={25} strokeLinecap="round" /></> : null}
        {gesture === "wave" ? <g transform={`rotate(${wave} 390 470)`}><Arm d="M380 470 Q500 500 560 360" /><circle cx={560} cy={352} r={42} fill={W} /><path d={"M560 374 m-15 0 a15 11 0 1 0 30 0 a15 11 0 1 0 -30 0"} fill={g} /><circle cx={537} cy={347} r={7} fill={g} /><circle cx={552} cy={334} r={7} fill={g} /><circle cx={569} cy={334} r={7} fill={g} /><circle cx={583} cy={347} r={7} fill={g} /></g> : null}
        {wow ? <><Arm d="M232 486 Q116 490 124 388" /><Arm d="M368 486 Q484 490 476 388" /><path d={star(40, 120, 30)} fill={g} /><path d={star(566, 90, 38)} fill={g} /></> : null}
        {gesture === "point" || gesture === "wave" ? <circle cx={352} cy={482} r={33} fill={W} /> : null}
        {wow ? <><circle cx={247} cy={488} r={41} fill={W} /><circle cx={353} cy={488} r={41} fill={W} /><path d={star(300, 545, 34)} fill={g} /></> : null}
        {/* scarf */}
        <path d="M352 410 L420 494 L380 492 L366 520 L326 424Z" fill={g} stroke={K} strokeWidth={9} strokeLinejoin="round" />
        <path d="M206 392 Q300 448 394 392 L400 424 Q300 484 200 424Z" fill={g} stroke={K} strokeWidth={9} strokeLinejoin="round" />
      </g>
    </svg>);
}
