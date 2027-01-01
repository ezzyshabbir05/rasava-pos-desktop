import { useId, type CSSProperties, type ReactNode } from 'react';
import { useThemeMode, type ColorMode } from '../lib/theme.tsx';

interface ScenePalette {
  wallGradient: string;
  sunShaft: string;
  baseboardFill: string;
  baseboardTop: string;
  baseboardShade: string;
  floorTop: string;
  floorBottom: string;
  floorGrid: string;
  floorShadow: string;
  lampCord: string;
  lampCap: string;
  lampShadeLit: string;
  lampShadeShade: string;
  lampRim: string;
  lampBulb: string;
  coneStop: string;
  coneOpacity: number;
  passTop: string;
  passMid: string;
  passBottom: string;
  plasterLit: string;
  plasterShade: string;
  plasterEdge: string;
  plinthFill: string;
  plinthTop: string;
  counterShadow: string;
  archReveal: string;
  hoodFill: string;
  hoodLip: string;
  shelfFill: string;
  backCounter: string;
  tumblerLight: string;
  tumblerWarm: string;
  pendantCord: string;
  pendantShade: string;
  pendantBulb: string;
  tileLitTop: string;
  tileLitBottom: string;
  tileShadeTop: string;
  tileShadeBottom: string;
  tileBack: string;
  tileEaveShadow: string;
  tileLipDark: string;
  tileLipLit: string;
  tileRidge: string;
  bracketDark: string;
  bracketLit: string;
  ledgeTop: string;
  ledgeFront: string;
  caneBase: string;
  caneLine: string;
  caneDot: string;
  woodLight: string;
  woodMid: string;
  woodDark: string;
  woodDeep: string;
  woodApronFront: string;
  woodApronSide: string;
  tableTop: string;
  tableRimFront: string;
  tableRimSide: string;
  chairBack: string;
  chairSeat: string;
  chairRimFront: string;
  chairRimSide: string;
  chairLegRear: string;
  chairLegRearDark: string;
  chairLegFront: string;
  chairLegFrontLit: string;
  leafMain: string;
  leafLight: string;
  leafDark: string;
  leafDeep: string;
  leafMid: string;
  leafVein: string;
  leafStem: string;
  potLit: string;
  potShade: string;
  potRimLit: string;
  potRimShade: string;
  potSoil: string;
  plateTop: string;
  plateEdge: string;
  plateStroke: string;
  napkinTop: string;
  napkinFront: string;
  napkinSide: string;
  glassFill: string;
  glassRim: string;
  glassBase: string;
  glassWater: string;
  chaiCup: string;
  chaiCupDark: string;
  chaiSaucerLit: string;
  chaiRim: string;
  chaiLiquid: string;
  steamColor: string;
  steamOpacity: number;
  kettleDark: string;
  kettleMain: string;
  kettleShade: string;
  kettleLid: string;
  kettleKnob: string;
  kadhaiMain: string;
  kadhaiRim: string;
  kadhaiDark: string;
  kadhaiRivet: string;
  deviceDark: string;
  deviceMid: string;
  deviceTop: string;
  deviceSide: string;
  deviceSlot: string;
  deviceLed: string;
  screenBg: string;
  screenTeal: string;
  screenPale: string;
  screenAccent: string;
  ticketPaper: string;
  ticketInk: string;
  ticketAccent: string;
  contactShadow: string;
}

const PALETTES: Record<ColorMode, ScenePalette> = {
  light: {
    wallGradient: 'linear-gradient(180deg, #cde0ed 0%, #d7e6f0 56%, #dce9f1 100%)',
    sunShaft:
      'linear-gradient(112deg, rgba(240,247,251,0) 14%, rgba(240,247,251,0.56) 36%, rgba(232,242,248,0.28) 54%, rgba(220,233,241,0) 74%)',
    baseboardFill: '#edf4f7',
    baseboardTop: '#c2d6e1',
    baseboardShade: '#c4d6e0',
    floorTop: '#2c444d',
    floorBottom: '#1f323a',
    floorGrid: '#4b6c76',
    floorShadow: '#132229',
    lampCord: '#1f2a2a',
    lampCap: '#dcd2bf',
    lampShadeLit: '#eee5d3',
    lampShadeShade: '#dfd4bd',
    lampRim: '#cfc1a6',
    lampBulb: '#fff7da',
    coneStop: '#fff7d6',
    coneOpacity: 0.4,
    passTop: '#f3c97c',
    passMid: '#f8d89a',
    passBottom: '#efc072',
    plasterLit: '#faf7ef',
    plasterShade: '#f0eadb',
    plasterEdge: '#ebe3d1',
    plinthFill: '#e2dac6',
    plinthTop: '#d3c9b2',
    counterShadow: '#e6decc',
    archReveal: '#e0c28a',
    hoodFill: '#dca357',
    hoodLip: '#c78d41',
    shelfFill: '#c58c42',
    backCounter: '#dea960',
    tumblerLight: '#f7e3b6',
    tumblerWarm: '#e9bc73',
    pendantCord: '#8f6a2e',
    pendantShade: '#ae8340',
    pendantBulb: '#fff8d6',
    tileLitTop: '#f58860',
    tileLitBottom: '#e46b42',
    tileShadeTop: '#de633c',
    tileShadeBottom: '#c54f2d',
    tileBack: '#b44524',
    tileEaveShadow: '#9d4224',
    tileLipDark: '#c74e2a',
    tileLipLit: '#e97249',
    tileRidge: '#e8714a',
    bracketDark: '#8a4c2d',
    bracketLit: '#9f5b38',
    ledgeTop: '#d9a870',
    ledgeFront: '#b9844e',
    caneBase: '#eccfa2',
    caneLine: '#c89a63',
    caneDot: '#b4814b',
    woodLight: '#cb955d',
    woodMid: '#b6804b',
    woodDark: '#996839',
    woodDeep: '#7c522a',
    woodApronFront: '#c9935c',
    woodApronSide: '#ae7a47',
    tableTop: '#e4bc8a',
    tableRimFront: '#cd9861',
    tableRimSide: '#b37d49',
    chairBack: '#d39e66',
    chairSeat: '#e6c496',
    chairRimFront: '#c9955e',
    chairRimSide: '#b9834e',
    chairLegRear: '#9c6a3b',
    chairLegRearDark: '#8e5e32',
    chairLegFront: '#b8824c',
    chairLegFrontLit: '#cc975f',
    leafMain: '#17806d',
    leafLight: '#289c8d',
    leafDark: '#116658',
    leafDeep: '#126b5b',
    leafMid: '#139b8d',
    leafVein: '#54b7a7',
    leafStem: '#155d51',
    potLit: '#a86342',
    potShade: '#8f4f33',
    potRimLit: '#bb714d',
    potRimShade: '#9f5a3a',
    potSoil: '#5e3a29',
    plateTop: '#fffcf5',
    plateEdge: '#ded8ca',
    plateStroke: '#c8c0af',
    napkinTop: '#f3eee3',
    napkinFront: '#ddd5c4',
    napkinSide: '#c9bfa9',
    glassFill: '#e9f3f6',
    glassRim: '#f7fbfd',
    glassBase: '#c4dbe3',
    glassWater: '#b7d8e4',
    chaiCup: '#e8714a',
    chaiCupDark: '#d95f3a',
    chaiSaucerLit: '#f0825b',
    chaiRim: '#faf0df',
    chaiLiquid: '#b37043',
    steamColor: '#ffffff',
    steamOpacity: 0.85,
    kettleDark: '#a65a2e',
    kettleMain: '#c67642',
    kettleShade: '#b56736',
    kettleLid: '#9c5127',
    kettleKnob: '#7f3f1d',
    kadhaiMain: '#bf6c3d',
    kadhaiRim: '#d98755',
    kadhaiDark: '#8f4725',
    kadhaiRivet: '#e9b574',
    deviceDark: '#1f2a2a',
    deviceMid: '#2a3e46',
    deviceTop: '#324952',
    deviceSide: '#1f2d33',
    deviceSlot: '#0d1417',
    deviceLed: '#54c4ac',
    screenBg: '#f7f4ec',
    screenTeal: '#9bc3be',
    screenPale: '#d9ece9',
    screenAccent: '#e97e57',
    ticketPaper: '#fffdf7',
    ticketInk: '#1f2a2a',
    ticketAccent: '#e8714a',
    contactShadow: '#9c6b3b',
  },
  dark: {
    wallGradient: 'linear-gradient(180deg, #16222a 0%, #1b2a34 56%, #1f303a 100%)',
    sunShaft:
      'linear-gradient(112deg, rgba(168,205,224,0) 14%, rgba(168,205,224,0.09) 36%, rgba(168,205,224,0.04) 54%, rgba(168,205,224,0) 74%)',
    baseboardFill: '#24353f',
    baseboardTop: '#324956',
    baseboardShade: '#19262d',
    floorTop: '#111d23',
    floorBottom: '#0b1418',
    floorGrid: '#283d46',
    floorShadow: '#060c0f',
    lampCord: '#0d1417',
    lampCap: '#4c463c',
    lampShadeLit: '#5b5347',
    lampShadeShade: '#4a4338',
    lampRim: '#3c362d',
    lampBulb: '#ffe7a3',
    coneStop: '#ffe7a3',
    coneOpacity: 0.16,
    passTop: '#6e5026',
    passMid: '#8a6530',
    passBottom: '#5e421e',
    plasterLit: '#2c2924',
    plasterShade: '#24211d',
    plasterEdge: '#36322b',
    plinthFill: '#1e1c18',
    plinthTop: '#2d2a24',
    counterShadow: '#1d1a16',
    archReveal: '#4c381c',
    hoodFill: '#614623',
    hoodLip: '#4f381b',
    shelfFill: '#4d361a',
    backCounter: '#5c4220',
    tumblerLight: '#b39562',
    tumblerWarm: '#96743c',
    pendantCord: '#3a2b14',
    pendantShade: '#694e26',
    pendantBulb: '#ffeab0',
    tileLitTop: '#8f4830',
    tileLitBottom: '#783823',
    tileShadeTop: '#733520',
    tileShadeBottom: '#5e2918',
    tileBack: '#4a2013',
    tileEaveShadow: '#38170e',
    tileLipDark: '#592717',
    tileLipLit: '#823f29',
    tileRidge: '#9c4f35',
    bracketDark: '#3f2619',
    bracketLit: '#523221',
    ledgeTop: '#6c5033',
    ledgeFront: '#513b25',
    caneBase: '#634f37',
    caneLine: '#4a3a28',
    caneDot: '#3c2e1f',
    woodLight: '#6b4d31',
    woodMid: '#5a4028',
    woodDark: '#47321f',
    woodDeep: '#362516',
    woodApronFront: '#61452b',
    woodApronSide: '#4d3621',
    tableTop: '#785838',
    tableRimFront: '#62462c',
    tableRimSide: '#4c3520',
    chairBack: '#664a2f',
    chairSeat: '#73563a',
    chairRimFront: '#5c4229',
    chairRimSide: '#4c3621',
    chairLegRear: '#47321f',
    chairLegRearDark: '#3c2a19',
    chairLegFront: '#543c25',
    chairLegFrontLit: '#61462b',
    leafMain: '#13574b',
    leafLight: '#1c6d61',
    leafDark: '#0e4239',
    leafDeep: '#0f493f',
    leafMid: '#116358',
    leafVein: '#2f8275',
    leafStem: '#0c3b33',
    potLit: '#6e402c',
    potShade: '#573121',
    potRimLit: '#7d4a34',
    potRimShade: '#643927',
    potSoil: '#362218',
    plateTop: '#bfb8aa',
    plateEdge: '#8a8478',
    plateStroke: '#6e685e',
    napkinTop: '#9c968a',
    napkinFront: '#7d776d',
    napkinSide: '#635f56',
    glassFill: '#5d737c',
    glassRim: '#849ca6',
    glassBase: '#455961',
    glassWater: '#3c5f6e',
    chaiCup: '#a64d32',
    chaiCupDark: '#8c3e26',
    chaiSaucerLit: '#b85a3b',
    chaiRim: '#c9bfae',
    chaiLiquid: '#6e4326',
    steamColor: '#d9e7ee',
    steamOpacity: 0.38,
    kettleDark: '#69391d',
    kettleMain: '#854c2a',
    kettleShade: '#734123',
    kettleLid: '#5c3118',
    kettleKnob: '#452411',
    kadhaiMain: '#7d4628',
    kadhaiRim: '#995936',
    kadhaiDark: '#592e17',
    kadhaiRivet: '#b88950',
    deviceDark: '#12191c',
    deviceMid: '#1c2a30',
    deviceTop: '#24353d',
    deviceSide: '#151f24',
    deviceSlot: '#080d0f',
    deviceLed: '#42b39b',
    screenBg: '#cfc9bc',
    screenTeal: '#608c86',
    screenPale: '#9fb8b4',
    screenAccent: '#c4623e',
    ticketPaper: '#dedad0',
    ticketInk: '#1c2628',
    ticketAccent: '#b85230',
    contactShadow: '#2e1d0f',
  },
};

function SceneDefs({ prefix, p }: { prefix: string; p: ScenePalette }) {
  return (
    <defs>
      <linearGradient id={`${prefix}-pass-bg`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={p.passTop} />
        <stop offset="55%" stopColor={p.passMid} />
        <stop offset="100%" stopColor={p.passBottom} />
      </linearGradient>

      <linearGradient id={`${prefix}-cone`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={p.coneStop} stopOpacity="0.65" />
        <stop offset="100%" stopColor={p.coneStop} stopOpacity="0" />
      </linearGradient>

      <linearGradient id={`${prefix}-floor`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={p.floorTop} />
        <stop offset="100%" stopColor={p.floorBottom} />
      </linearGradient>

      <pattern id={`${prefix}-cane`} width="6" height="6" patternUnits="userSpaceOnUse">
        <rect width="6" height="6" fill={p.caneBase} />
        <path d="M0 3H6M3 0V6" stroke={p.caneLine} strokeWidth="0.85" opacity="0.7" />
        <circle cx="3" cy="3" r="0.6" fill={p.caneDot} opacity="0.55" />
      </pattern>

      <linearGradient id={`${prefix}-plaster`} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor={p.plasterLit} />
        <stop offset="100%" stopColor={p.plasterShade} />
      </linearGradient>

      <linearGradient id={`${prefix}-tile-lit`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={p.tileLitTop} />
        <stop offset="100%" stopColor={p.tileLitBottom} />
      </linearGradient>
      <linearGradient id={`${prefix}-tile-shade`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={p.tileShadeTop} />
        <stop offset="100%" stopColor={p.tileShadeBottom} />
      </linearGradient>

      <clipPath id={`${prefix}-kot-clip`}>
        <polygon points="1038,340 1082,340 1082,448.2 1038,447.2" />
      </clipPath>

      <clipPath id={`${prefix}-arch-desk`}>
        <path d="M936 476 V306 C936 232 989 196 1072 196 H1164 C1216 196 1246 232 1246 306 V476 Z" />
      </clipPath>
    </defs>
  );
}

function PlateStack({
  x,
  baseY,
  w,
  count,
  p,
}: {
  x: number;
  baseY: number;
  w: number;
  count: number;
  p: ScenePalette;
}) {
  const rx = w / 2;
  const cx = x + rx;
  return (
    <g>
      {Array.from({ length: count }).map((_, i) => {
        const y = baseY - i * 6.5;
        return (
          <g key={i}>
            <ellipse
              cx={cx}
              cy={y}
              rx={rx}
              ry={w * 0.12}
              fill={i === count - 1 ? p.plateTop : p.plateEdge}
            />
            {i < count - 1 && (
              <path
                d={`M${x} ${y} Q${cx} ${y + w * 0.16} ${x + w} ${y}`}
                fill="none"
                stroke={p.plateStroke}
                strokeWidth="1.2"
              />
            )}
          </g>
        );
      })}
      <ellipse
        cx={cx}
        cy={baseY - (count - 1) * 6.5}
        rx={rx * 0.72}
        ry={w * 0.07}
        fill="none"
        stroke={p.plateEdge}
        strokeWidth="1.1"
      />
    </g>
  );
}

function TrailingVines({
  x,
  y,
  scale = 1,
  p,
}: {
  x: number;
  y: number;
  scale?: number;
  p: ScenePalette;
}) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`}>
      <g fill="none" stroke={p.leafStem} strokeWidth="2" strokeLinecap="round">
        <path d="M-6 -12 C-22 14 -38 24 -48 44" />
        <path d="M4 -12 C-14 28 -22 62 -12 96" />
        <path d="M16 -12 C-2 38 4 82 -4 120" />
        <path d="M28 -12 C18 42 28 74 16 108" />
      </g>
      {[
        [-20, 11, -38, 10, 5],
        [-34, 24, -46, 10.5, 5.2],
        [-46, 41, -54, 10, 5],
        [-6, 16, -34, 10.5, 5.2],
        [-14, 41, -46, 10.5, 5.4],
        [-16, 68, -28, 10, 5.2],
        [-13, 92, -38, 10, 5],
        [6, 26, 24, 10.5, 5.2],
        [3, 56, 32, 10.5, 5.4],
        [0, 88, -22, 10, 5],
        [-2, 112, 18, 9.5, 4.8],
        [23, 29, 32, 10, 5],
        [23, 58, 36, 10.5, 5.2],
        [21, 85, 22, 10, 5],
        [17, 103, 34, 9.5, 4.8],
      ].map(([lx, ly, rot, rx, ry], idx) => (
        <ellipse
          key={idx}
          cx={lx}
          cy={ly}
          rx={rx}
          ry={ry}
          transform={`rotate(${rot} ${lx} ${ly})`}
          fill={idx % 2 === 0 ? p.leafMain : p.leafLight}
        />
      ))}
    </g>
  );
}

function PassPlanter({
  x,
  baseY,
  scale = 1,
  p,
}: {
  x: number;
  baseY: number;
  scale?: number;
  p: ScenePalette;
}) {
  return (
    <g transform={`translate(${x} ${baseY}) scale(${scale})`}>
      <ellipse cx="0" cy="1" rx="22" ry="3.8" fill={p.contactShadow} opacity="0.34" />
      <g fill="none" stroke={p.leafStem} strokeWidth="1.9" strokeLinecap="round">
        <path d="M-4 -35 C-10 -52 -20 -64 -26 -72" />
        <path d="M0 -35 C-2 -56 2 -72 6 -82" />
        <path d="M5 -35 C12 -52 22 -62 30 -68" />
        <path d="M-8 -35 C-18 -46 -26 -50 -34 -52" />
        <path d="M10 -35 C18 -44 26 -46 34 -46" />
      </g>
      {[
        [-14, -56, -42, 10, 5],
        [-25, -70, -34, 9.5, 4.8],
        [1, -58, -76, 10.5, 5],
        [6, -79, -68, 9.5, 4.8],
        [16, -54, 34, 10, 5],
        [28, -66, 26, 9.5, 4.8],
        [-20, -46, -18, 9.5, 4.8],
        [-31, -51, -12, 8.8, 4.4],
        [22, -43, 12, 9.5, 4.8],
        [32, -46, 8, 8.5, 4.2],
      ].map(([lx, ly, rot, rx, ry], idx) => (
        <ellipse
          key={`up-${idx}`}
          cx={lx}
          cy={ly}
          rx={rx}
          ry={ry}
          transform={`rotate(${rot} ${lx} ${ly})`}
          fill={idx % 3 === 0 ? p.leafMain : idx % 3 === 1 ? p.leafLight : p.leafDark}
        />
      ))}

      <path d="M-21 -30 H21 L15 0 H-15 Z" fill={p.potLit} />
      <path d="M0 -30 H21 L15 0 H0 Z" fill={p.potShade} />
      <rect x="-24" y="-36" width="48" height="8" rx="2.5" fill={p.potRimLit} />
      <rect x="0" y="-36" width="24" height="8" rx="2.5" fill={p.potRimShade} />
      <ellipse cx="0" cy="-35.5" rx="20" ry="3.2" fill={p.potSoil} />

      <g fill="none" stroke={p.leafStem} strokeWidth="1.9" strokeLinecap="round">
        <path d="M-11 -35 C-22 -24 -24 -2 -16 28 C-12 44 -14 58 -10 70" />
        <path d="M0 -35 C-6 -14 2 14 -3 46 C-5 60 -2 72 -1 80" />
        <path d="M12 -35 C22 -22 24 2 15 32 C11 46 13 58 9 68" />
      </g>
      {[
        [-19, -18, -56, 9.5, 4.8],
        [-21, 2, -48, 10, 5],
        [-17, 24, -40, 9.8, 4.8],
        [-14, 46, -34, 9.2, 4.6],
        [-11, 66, -28, 8.6, 4.2],
        [-2, -10, 26, 9.6, 4.8],
        [-1, 14, -24, 9.8, 4.8],
        [-2, 38, 28, 9.6, 4.8],
        [-3, 58, -22, 9.2, 4.5],
        [-1, 76, 18, 8.5, 4.2],
        [20, -14, 48, 9.5, 4.8],
        [20, 8, 40, 9.8, 4.8],
        [16, 28, 34, 9.5, 4.7],
        [13, 48, 30, 9, 4.4],
        [10, 64, 24, 8.4, 4.1],
      ].map(([lx, ly, rot, rx, ry], idx) => (
        <ellipse
          key={`tr-${idx}`}
          cx={lx}
          cy={ly}
          rx={rx}
          ry={ry}
          transform={`rotate(${rot} ${lx} ${ly})`}
          fill={idx % 2 === 0 ? p.leafMain : p.leafLight}
        />
      ))}
    </g>
  );
}

function StaticKotTicket({
  x,
  y,
  w,
  h,
  clipId,
  p,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  clipId: string;
  p: ScenePalette;
}) {
  return (
    <g clipPath={`url(#${clipId})`}>
      <path
        d={`M${x} ${y + 3} L${x + w * 0.14} ${y} L${x + w * 0.28} ${y + 3} L${x + w * 0.42} ${y} L${x + w * 0.57} ${y + 3} L${x + w * 0.71} ${y} L${x + w * 0.85} ${y + 3} L${x + w} ${y} V${y + h} H${x} Z`}
        fill={p.ticketPaper}
      />
      <rect x={x + w * 0.16} y={y + h * 0.18} width={w * 0.52} height="2.2" fill={p.ticketInk} opacity="0.48" />
      <rect x={x + w * 0.16} y={y + h * 0.32} width={w * 0.68} height="1.6" fill={p.ticketInk} opacity="0.22" />
      <rect x={x + w * 0.16} y={y + h * 0.44} width={w * 0.58} height="1.8" fill={p.ticketAccent} opacity="0.7" />
      <rect x={x + w * 0.16} y={y + h * 0.56} width={w * 0.64} height="1.6" fill={p.ticketInk} opacity="0.22" />
      <rect x={x + w * 0.16} y={y + h * 0.68} width={w * 0.42} height="1.6" fill={p.ticketInk} opacity="0.2" />
      <line
        x1={x + w * 0.12}
        y1={y + h * 0.84}
        x2={x + w * 0.88}
        y2={y + h * 0.84}
        stroke={p.ticketInk}
        strokeOpacity="0.25"
        strokeWidth="1"
        strokeDasharray="2.5 2.5"
      />
    </g>
  );
}

function BananaPlant({
  x,
  baseY,
  scale = 1,
  p,
}: {
  x: number;
  baseY: number;
  scale?: number;
  p: ScenePalette;
}) {
  return (
    <g transform={`translate(${x} ${baseY}) scale(${scale})`}>
      <g strokeLinecap="round" strokeLinejoin="round">
        {/* Rear shorter inner-left frond */}
        <path d="M-12 -122 C-16 -156 -22 -184 -32 -208" stroke={p.leafDark} strokeWidth="3" fill="none" />
        <path
          d="M-32 -208 C-48 -228 -54 -258 -48 -286 C-28 -272 -16 -246 -22 -222 C-25 -215 -28 -210 -32 -208 Z"
          fill={p.leafDark}
        />
        <path
          d="M-32 -208 C-41 -234 -46 -260 -48 -286"
          stroke={p.leafVein}
          strokeWidth="1.4"
          fill="none"
          opacity="0.7"
        />

        {/* Tall hero banana frond */}
        <path d="M-8 -122 C-12 -214 -10 -286 8 -342" stroke={p.leafStem} strokeWidth="4.4" fill="none" />
        <path
          d="M8 -342 C-12 -396 8 -484 74 -548 C96 -496 98 -446 84 -412 L64 -420 L76 -394 C64 -366 36 -348 8 -342 Z"
          fill={p.leafMain}
        />
        <path
          d="M8 -342 C26 -406 48 -482 74 -548 C96 -496 98 -446 84 -412 L64 -420 L76 -394 C64 -366 36 -348 8 -342 Z"
          fill={p.leafDeep}
          opacity="0.48"
        />
        <path d="M8 -342 C24 -404 48 -480 74 -548" stroke={p.leafVein} strokeWidth="2" fill="none" />

        {/* Asymmetric mid-height left frond */}
        <path d="M-18 -122 C-28 -180 -36 -226 -40 -270" stroke={p.leafDark} strokeWidth="3.6" fill="none" />
        <path
          d="M-40 -270 C-60 -318 -64 -390 -52 -448 C-26 -406 -12 -348 -22 -304 L-34 -314 L-28 -288 C-32 -278 -36 -272 -40 -270 Z"
          fill={p.leafMid}
        />
        <path
          d="M-40 -270 C-48 -328 -50 -390 -52 -448 C-26 -406 -12 -348 -22 -304 L-34 -314 L-28 -288 C-32 -278 -36 -272 -40 -270 Z"
          fill={p.leafDark}
          opacity="0.34"
        />
        <path d="M-40 -270 C-48 -328 -50 -390 -52 -448" stroke={p.leafVein} strokeWidth="1.8" fill="none" />

        {/* Sweeping lower-right arching banana frond */}
        <path d="M6 -122 C20 -180 42 -224 72 -254" stroke={p.leafStem} strokeWidth="3.8" fill="none" />
        <path
          d="M72 -254 C96 -306 146 -342 198 -342 C180 -306 152 -280 124 -268 L128 -282 L106 -262 C92 -256 80 -254 72 -254 Z"
          fill={p.leafLight}
        />
        <path
          d="M72 -254 C112 -292 156 -326 198 -342 C180 -306 152 -280 124 -268 L128 -282 L106 -262 C92 -256 80 -254 72 -254 Z"
          fill={p.leafDeep}
          opacity="0.34"
        />
        <path d="M72 -254 C110 -292 156 -324 198 -342" stroke={p.leafVein} strokeWidth="1.8" fill="none" />

        {/* Organic arching right shoot */}
        <path d="M14 -122 C30 -164 56 -196 102 -214" stroke={p.leafStem} strokeWidth="2.4" fill="none" />
        <path d="M34 -158 C30 -174 44 -186 58 -182 C52 -168 42 -159 34 -158 Z" fill={p.leafMain} />
        <path d="M49 -178 C60 -184 74 -178 82 -168 C68 -166 56 -170 49 -178 Z" fill={p.leafDark} />
        <path d="M66 -194 C66 -210 78 -220 92 -218 C86 -204 74 -195 66 -194 Z" fill={p.leafLight} />
        <path d="M84 -207 C96 -214 110 -208 118 -196 C104 -194 92 -200 84 -207 Z" fill={p.leafMain} />
        <path d="M101 -214 C112 -224 126 -226 138 -220 C128 -210 114 -208 101 -214 Z" fill={p.leafLight} />

        {/* Low asymmetric unfurling sprout */}
        <path d="M-2 -122 C-2 -148 -10 -166 -14 -178" stroke={p.leafDark} strokeWidth="2.2" fill="none" />
        <path d="M-12 -168 C-2 -178 12 -178 20 -170 C10 -162 -2 -160 -12 -168 Z" fill={p.leafMain} />
        <path d="M-14 -178 C-24 -188 -26 -202 -18 -212 C-10 -200 -8 -188 -14 -178 Z" fill={p.leafDark} />
      </g>

      {/* Terracotta pot body */}
      <path d="M-36 -114 H36 L24 0 H-24 Z" fill={p.potLit} />
      <path d="M0 -114 H36 L24 0 H0 Z" fill={p.potShade} />
      <rect x="-35.5" y="-110" width="71" height="5" fill={p.potSoil} opacity="0.28" />
      <rect x="-40" y="-124" width="80" height="14" rx="3" fill={p.potRimLit} />
      <rect x="0" y="-124" width="40" height="14" rx="3" fill={p.potRimShade} />
      <ellipse cx="0" cy="-123" rx="34" ry="3.8" fill={p.potSoil} />
    </g>
  );
}

const sceneSvgStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  height: '100%',
  overflow: 'visible',
};

function StaticHeroScene({ prefix, p }: { prefix: string; p: ScenePalette }) {
  const tileCount = 34;

  return (
    <svg
      viewBox="0 0 1248 880"
      fill="none"
      preserveAspectRatio="xMidYMax meet"
      aria-hidden="true"
      style={sceneSvgStyle}
    >
      <SceneDefs prefix={prefix} p={p} />

      {/* Extended horizontal baseboard molding */}
      <rect x="-2200" y="660" width="5648" height="26" fill={p.baseboardFill} />
      <rect x="-2200" y="658" width="5648" height="3" fill={p.baseboardTop} />
      <rect x="-2200" y="678" width="5648" height="8" fill={p.baseboardShade} />

      {/* Extended slate-teal tiled floor */}
      <rect x="-2200" y="686" width="5648" height="420" fill={`url(#${prefix}-floor)`} />
      <g stroke={p.floorGrid} strokeWidth="1.2" opacity="0.55">
        <line x1="-2200" y1="716" x2="3448" y2="716" />
        <line x1="-2200" y1="756" x2="3448" y2="756" />
        <line x1="-2200" y1="806" x2="3448" y2="806" />
        <line x1="-2200" y1="862" x2="3448" y2="862" />
        {Array.from({ length: tileCount }).map((_, i) => {
          const offset = i - Math.floor(tileCount / 2);
          const topX = 624 + offset * 102;
          const botX = 624 + offset * 158;
          return <line key={i} x1={topX} y1="686" x2={botX} y2="880" />;
        })}
      </g>
      <rect x="852" y="686" width="2596" height="44" fill={p.floorShadow} opacity="0.22" />

      {/* Left overhead pendant lamp */}
      <g transform="translate(6 0)">
        <line x1="234" y1="-2000" x2="234" y2="148" stroke={p.lampCord} strokeWidth="2.4" />
        <rect x="223" y="146" width="22" height="14" rx="3" fill={p.lampCap} />
        <path
          d="M223 160 C223 184 190 198 178 220 H290 C278 198 245 184 245 160 Z"
          fill={p.lampShadeLit}
        />
        <path
          d="M242 160 C242 184 274 198 290 220 H252 C244 202 239 184 239 160 Z"
          fill={p.lampShadeShade}
        />
        <ellipse cx="234" cy="220" rx="56" ry="8" fill={p.lampRim} />
        <circle cx="234" cy="221" r="11" fill={p.lampBulb} />
        <polygon
          points="184,226 284,226 322,340 146,340"
          fill={`url(#${prefix}-cone)`}
          opacity={p.coneOpacity}
        />
      </g>

      {/* Indoor banana / bird-of-paradise plant */}
      <BananaPlant x={-4} baseY={700} scale={1} p={p} />

      {/* Left dining vignette */}
      <g transform="translate(6 0)">
        <ellipse cx="228" cy="772" rx="200" ry="27" fill={p.floorShadow} opacity="0.38" />

        {/* Rear left rattan chair */}
        <g>
          <path d="M36 550 Q33 518 68 518 H90 Q120 518 120 550 L118 640 H36 Z" fill={p.chairBack} />
          <path
            d="M44 550 Q42 526 68 526 H88 Q112 526 112 550 L110 616 H44 Z"
            fill={`url(#${prefix}-cane)`}
          />
          <polygon points="36,642 45,642 35,748 26,748" fill={p.chairLegRear} />
          <polygon points="113,640 122,640 118,744 109,744" fill={p.chairLegRearDark} />
          <polygon points="53,667 62,667 55,772 46,772" fill={p.chairLegFront} />
          <polygon points="141,664 150,664 154,768 145,768" fill={p.chairLegFrontLit} />
          <polygon points="36,638 122,634 152,662 56,668" fill={p.chairSeat} />
          <polygon points="36,638 56,668 56,676 36,646" fill={p.chairRimSide} />
          <polygon points="56,668 152,662 152,670 56,676" fill={p.chairRimFront} />
          <polygon points="84,642 94,642 94,672 84,673" fill={p.contactShadow} opacity="0.22" />
        </g>

        {/* Warm teak dining table */}
        <g>
          <polygon points="204,610 218,610 216,748 206,748" fill={p.woodDark} />
          <polygon points="218,610 223,607 221,745 216,748" fill={p.woodDeep} />
          <polygon points="368,576 382,576 380,748 370,748" fill={p.woodDark} />
          <polygon points="382,576 387,573 385,745 380,748" fill={p.woodDeep} />
          <polygon points="64,638 82,638 80,792 66,792" fill={p.woodLight} />
          <polygon points="82,638 88,634 86,789 80,792" fill={p.woodMid} />
          <polygon points="248,640 266,640 264,792 250,792" fill={p.woodMid} />
          <polygon points="266,640 274,635 271,789 264,792" fill={p.woodDark} />
          <polygon points="62,616 266,618 266,646 62,642" fill={p.woodApronFront} />
          <polygon points="266,618 386,554 386,580 266,646" fill={p.woodApronSide} />
          <polygon points="56,604 196,536 398,536 274,608" fill={p.tableTop} />
          <polygon points="56,604 274,608 274,622 56,618" fill={p.tableRimFront} />
          <polygon points="274,608 398,536 398,550 274,622" fill={p.tableRimSide} />
        </g>

        {/* Masala chai cup & saucer with static steam wisps */}
        <g>
          <ellipse cx="162" cy="576" rx="28" ry="8" fill={p.chaiCupDark} opacity="0.24" />
          <ellipse cx="162" cy="574" rx="24" ry="7.5" fill={p.chaiCupDark} />
          <ellipse cx="162" cy="572" rx="20" ry="5.5" fill={p.chaiSaucerLit} />
          <path
            d="M175 551.5 C191 550 191 566 172 564.5"
            fill="none"
            stroke={p.chaiCupDark}
            strokeWidth="4"
            strokeLinecap="round"
          />
          <path
            d="M144 548 H180 C180 564 174 572 162 572 C150 572 144 564 144 548 Z"
            fill={p.chaiCup}
          />
          <ellipse cx="162" cy="548" rx="18" ry="5.2" fill={p.chaiRim} />
          <ellipse cx="162" cy="548" rx="14.5" ry="3.8" fill={p.chaiLiquid} />
          <g
            fill="none"
            stroke={p.steamColor}
            strokeWidth="2.8"
            strokeLinecap="round"
            opacity={p.steamOpacity}
          >
            <path d="M154 536 C149 525 159 515 153 502" opacity="0.72" />
            <path d="M162 533 C167 522 157 512 163 497" opacity="0.9" />
            <path d="M170 536 C175 526 166 517 171 505" opacity="0.65" />
          </g>
        </g>

        {/* Guest place setting */}
        <g>
          <ellipse cx="268" cy="566" rx="34" ry="11" fill={p.contactShadow} opacity="0.28" />
          <ellipse cx="268" cy="564" rx="30" ry="9.5" fill={p.plateEdge} />
          <ellipse cx="268" cy="562.5" rx="28.5" ry="8.5" fill={p.plateTop} />
          <ellipse cx="268" cy="562.5" rx="19" ry="5.5" fill="none" stroke={p.plateStroke} strokeWidth="1.2" />
          <polygon points="304,548 338,544 352,556 318,560" fill={p.napkinTop} />
          <polygon points="304,548 318,560 318,564 304,552" fill={p.napkinFront} />
          <polygon points="318,560 352,556 352,560 318,564" fill={p.napkinSide} />
          <polygon points="222,528 238,528 236,554 224,554" fill={p.glassFill} opacity="0.72" />
          <ellipse cx="230" cy="528" rx="8" ry="2.6" fill={p.glassRim} opacity="0.9" />
          <ellipse cx="230" cy="552" rx="6" ry="2" fill={p.glassBase} opacity="0.7" />
          <polygon points="224,539 236,539 235,551 225,551" fill={p.glassWater} opacity="0.45" />
        </g>

        {/* Right foreground rattan chair */}
        <g>
          <polygon points="341,622 351,622 352,734 342,734" fill={p.chairLegRearDark} />
          <polygon points="431,632 442,632 450,750 439,750" fill={p.chairLegRear} />
          <polygon points="294,648 305,648 310,768 299,768" fill={p.chairLegFront} />
          <polygon points="379,662 391,662 400,784 388,784" fill={p.chairLegFrontLit} />
          <polygon points="292,642 346,611 442,628 388,659" fill={p.chairSeat} />
          <polygon points="292,642 388,659 388,667 292,650" fill={p.chairRimFront} />
          <polygon points="388,659 442,628 442,636 388,667" fill={p.chairRimSide} />
          <path
            d="M388 661 L410 554 Q417 522 448 524 Q468 526 462 558 L442 632 Z"
            fill={p.chairBack}
          />
          <path
            d="M397 653 L417 560 Q422 534 446 535 Q456 537 453 558 L435 625 Z"
            fill={`url(#${prefix}-cane)`}
          />
        </g>
      </g>

      {/* RIGHT: Contemporary Indian Open Kitchen Pass */}
      <g>
        <rect x="854" y="-2000" width="2594" height="2686" fill={`url(#${prefix}-plaster)`} />
        <polygon points="854,-2000 874,-2000 874,686 854,686" fill={p.plasterEdge} />
        <rect x="844" y="684" width="2604" height="24" fill={p.plinthFill} />
        <rect x="844" y="680" width="2604" height="6" fill={p.plinthTop} />
        <polygon points="854,518 3448,518 3448,680 1054,680 854,562" fill={p.counterShadow} opacity="0.7" />

        {/* Glowing arched kitchen pass interior */}
        <path
          d="M936 476 V306 C936 232 989 196 1072 196 H1164 C1216 196 1246 232 1246 306 V476 Z"
          fill={`url(#${prefix}-pass-bg)`}
        />
        <g clipPath={`url(#${prefix}-arch-desk)`}>
          <rect x="916" y="156" width="42" height="364" fill={p.archReveal} opacity="0.45" />
          <polygon points="1098,156 1264,156 1264,266 1094,266 1118,232" fill={p.hoodFill} />
          <rect x="1088" y="266" width="176" height="8" fill={p.hoodLip} />
          <rect x="1086" y="348" width="178" height="8" fill={p.shelfFill} />

          {/* Chai kettle */}
          <g transform="translate(1108 310)">
            <path d="M11 27 C3 25 1 19 -1 13 L4 12 C5 17 8 21 13 21" fill={p.kettleDark} />
            <path
              d="M32 17 C45 14 46 31 33 32"
              stroke={p.kettleDark}
              strokeWidth="3.2"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M12 15 H32 C39 18 40 31 34 37.5 Q22 39.5 10 37.5 C4 31 5 18 12 15 Z"
              fill={p.kettleMain}
            />
            <path d="M22 15 H32 C39 18 40 31 34 37.5 Q28 38.5 22 38.5 Z" fill={p.kettleShade} />
            <ellipse cx="22" cy="15" rx="11.5" ry="3" fill={p.kettleDark} />
            <path d="M12 15 Q22 5.5 32 15 Z" fill={p.kettleLid} />
            <circle cx="22" cy="8.2" r="2.6" fill={p.kettleKnob} />
          </g>

          {/* Glass tumblers */}
          <polygon points="1162,324 1176,324 1174,348 1164,348" fill={p.tumblerLight} opacity="0.8" />
          <polygon points="1184,324 1198,324 1196,348 1186,348" fill={p.tumblerLight} opacity="0.8" />
          <polygon points="1208,328 1222,328 1220,348 1210,348" fill={p.tumblerWarm} opacity="0.9" />
          <polygon points="1228,322 1242,322 1240,348 1230,348" fill={p.tumblerWarm} opacity="0.9" />

          {/* Interior back counter & copper kadhai */}
          <rect x="916" y="424" width="350" height="96" fill={p.backCounter} />
          <g transform="translate(1098 396)">
            <path
              d="M4 12 C-9 8 -9 22 9 22"
              stroke={p.kadhaiDark}
              strokeWidth="2.8"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M58 12 C71 8 71 22 53 22"
              stroke={p.kadhaiDark}
              strokeWidth="2.8"
              strokeLinecap="round"
              fill="none"
            />
            <path d="M0 10 H62 C60 32 48 40 31 40 C14 40 2 32 0 10 Z" fill={p.kadhaiMain} />
            <ellipse cx="31" cy="10" rx="31" ry="6" fill={p.kadhaiRim} />
            <ellipse cx="31" cy="10" rx="24" ry="3.8" fill={p.kadhaiDark} />
            <circle cx="5" cy="15" r="1.4" fill={p.kadhaiRivet} />
            <circle cx="57" cy="15" r="1.4" fill={p.kadhaiRivet} />
          </g>

          {/* Hanging brass pendants */}
          {[
            [994, 290],
            [1048, 268],
          ].map(([px, py]) => (
            <g key={px}>
              <line x1={px} y1="150" x2={px} y2={py - 18} stroke={p.pendantCord} strokeWidth="2" />
              <path
                d={`M${px - 7} ${py - 18} H${px + 7} L${px + 18} ${py + 4} H${px - 18} Z`}
                fill={p.pendantShade}
              />
              <circle cx={px} cy={py + 4} r="5.5" fill={p.pendantBulb} />
              <polygon
                points={`${px - 16},${py + 6} ${px + 16},${py + 6} ${px + 54},444 ${px - 54},444`}
                fill={`url(#${prefix}-cone)`}
                opacity="0.52"
              />
            </g>
          ))}
        </g>

        {/* Trailing greenery */}
        <TrailingVines x={1192} y={168} scale={1.15} p={p} />

        {/* Terracotta Mangalore-tiled awning */}
        <g>
          <polygon points="852,162 868,162 868,236 854,236" fill={p.bracketDark} />
          <polygon points="824,162 854,162 854,218 824,174" fill={p.bracketLit} />
          <polygon points="814,158 3448,158 3448,176 824,176" fill={p.tileEaveShadow} />
          <polygon points="828,88 3448,88 3448,160 816,160" fill={p.tileBack} />
          {Array.from({ length: 78 }).map((_, i) => {
            const tx = 816 + i * 33.8;
            return (
              <g key={i}>
                <polygon
                  points={`${tx + 12},88 ${tx + 38},88 ${tx + 32},160 ${tx},160`}
                  fill={i % 2 === 0 ? `url(#${prefix}-tile-lit)` : `url(#${prefix}-tile-shade)`}
                />
                <ellipse cx={tx + 16} cy="160" rx="16.5" ry="7" fill={p.tileLipDark} />
                <ellipse cx={tx + 16} cy="158" rx="14" ry="5" fill={p.tileLipLit} />
              </g>
            );
          })}
          <rect x="826" y="84" width="2622" height="10" rx="5" fill={p.tileRidge} />
        </g>

        {/* Wooden pass ledge */}
        <rect x="838" y="476" width="2610" height="16" fill={p.ledgeTop} />
        <rect x="838" y="492" width="2610" height="8" fill={p.ledgeFront} />

        {/* Kitchen POS / KDS screen */}
        <g>
          <ellipse cx="990" cy="475" rx="34" ry="4.5" fill={p.contactShadow} opacity="0.35" />
          <polygon points="964,476 1014,476 1020,470 970,470" fill={p.deviceMid} />
          <polygon points="980,450 998,450 1002,473 976,473" fill={p.deviceSide} />
          <polygon points="948,400 1030,400 1024,454 942,454" fill={p.deviceDark} />
          <polygon points="954,406 1023,406 1018,448 949,448" fill={p.screenBg} />
          <polygon points="959,411 989,411 986,443 956,443" fill={p.screenTeal} />
          <polygon points="994,411 1018,411 1016,427 992,427" fill={p.screenPale} />
          <polygon points="992,431 1016,431 1014,443 990,443" fill={p.screenAccent} opacity="0.88" />
        </g>

        {/* Thermal KOT printer with static printed ticket */}
        <g>
          <ellipse cx="1062" cy="476" rx="28" ry="4" fill={p.contactShadow} opacity="0.35" />
          <polygon points="1036,450 1048,439 1088,440 1077,451" fill={p.deviceTop} />
          <polygon points="1044,444 1078,445 1075,448.2 1041,447.2" fill={p.deviceSlot} />
          <polygon points="1036,450 1077,451 1077,476 1036,475" fill={p.deviceDark} />
          <polygon points="1077,451 1088,440 1088,465 1077,476" fill={p.deviceMid} />
          <circle cx="1069" cy="462" r="2" fill={p.deviceLed} />
          <StaticKotTicket x={1045} y={392} w={28} h={58} clipId={`${prefix}-kot-clip`} p={p} />
          <line
            x1="1041"
            y1="447.2"
            x2="1075"
            y2="448.2"
            stroke={p.deviceSlot}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </g>

        {/* Stacked stoneware plates */}
        <PlateStack x={1108} baseY={472} w={50} count={9} p={p} />
        <PlateStack x={1164} baseY={472} w={44} count={6} p={p} />

        {/* Terracotta planter on wooden pass ledge */}
        <PassPlanter x={1206} baseY={476} scale={0.96} p={p} />
      </g>
    </svg>
  );
}

export function LoginBackground({ children }: { children: ReactNode }) {
  const { mode } = useThemeMode();
  const palette = PALETTES[mode];
  const rawId = useId();
  const prefix = `rasava-login-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        background: palette.wallGradient,
        transition: 'background 200ms ease',
      }}
    >
      {/* Static diagonal sunlit daylight shaft */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: '-8%',
          pointerEvents: 'none',
          background: palette.sunShaft,
        }}
      />

      {/* Static hero-inspired restaurant illustration */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'center',
        }}
      >
        <StaticHeroScene prefix={prefix} p={palette} />
      </div>

      {/* Foreground UI */}
      <div style={{ position: 'relative', zIndex: 1, width: '100%', height: '100%' }}>{children}</div>
    </div>
  );
}
