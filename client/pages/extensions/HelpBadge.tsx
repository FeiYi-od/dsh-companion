import type {Action} from './home-activity.ts'

const white='var(--atlas-white)',ice='var(--atlas-belly)',blue='var(--atlas-whale)'
const sun='var(--atlas-sun)',rose='var(--atlas-petal)',coral='var(--atlas-red)'

const palm=<>
  <path fill="var(--atlas-wool)" d="M7 29Q3 24 4 18l1-3q1-2 3 0l1 4 6-10q2-3 4 0l-5 11 3-2q3-1 2 3l-3 6-4 4Z"/>
  <path fill={blue} d="M4 26l10 4-2 6-10-4Z"/>
</>
const icons={
  idle:<>
    {palm}
    <g transform="translate(40 0) scale(-1 1)">{palm}</g>
    <path stroke={sun} strokeWidth="3" d="M20 2v3M10 4l2 3M30 4l-2 3"/>
  </>,
  code:<>
    <path fill={sun} d="M11 21a9 9 0 1 1 14-5q-1 3 4 3 4 0 7-4c3 11-4 19-16 19C8 34 4 27 11 21Z"/>
    <path fill={coral} d="M9 13q-3 2-6 1 0 6 8 5Z"/>
    <circle cx="14" cy="12" r="2.1" stroke="none" fill="currentColor"/>
    <ellipse cx="17" cy="17" rx="3" ry="1.7" stroke="none" fill={rose}/>
    <path fill="var(--atlas-wool)" stroke="var(--atlas-replay)" strokeWidth="1.5" d="M17 24q2-4 7-1 3 1 6-1c-1 8-15 10-13 2Z"/>
    <path stroke={white} d="M17 7q3 0 4 2"/>
  </>,
  read:<g transform="rotate(-8 20 20)">
    <path fill={blue} d="M4 9h32v24H23q-3 4-6 0H4Z"/>
    <path fill={white} d="M6 6q7-2 14 2 4-3 9-3l5 6v18q-8-1-14 2-8-4-14-2ZM20 8v23"/>
    <path fill={ice} d="M29 5v7l5-1Z"/>
    <path fill={coral} d="M10 5h6v15l-3-3-3 3Z"/>
    <path stroke={blue} d="M24 17l6-1m-6 6 6-1"/>
  </g>,
  eat:<>
    <path fill={ice} d="M4 23l5-6h22l5 6v10q0 2-3 2H7q-3 0-3-2Z"/>
    <path fill={white} d="M13 21Q14 13 7 9q4-6 12-4 6 2 13-1-6 8-5 17Z"/>
    <path stroke="var(--atlas-silver)" fill="none" d="M11 9q10-2 9 11m7-9-3 8"/>
    <path fill={rose} d="M4 23h32v9q0 3-3 3H7q-3 0-3-3Z"/>
    <path fill={white} stroke="none" d="M20 33c-9-6-3-9 0-6 3-3 9 0 0 6Z"/>
  </>,
  cook:<>
    <path fill={blue} d="M16 24 31 5a3.5 3.5 0 1 1 5 5L19 27Z"/>
    <path fill={ice} d="M4 26q11-9 21-3c1 12-16 18-21 3Z"/>
    <ellipse fill={sun} cx="14.5" cy="24" rx="10.6" ry="5.1" transform="rotate(-12 14.5 24)"/>
    <path stroke="var(--atlas-pine)" strokeWidth="2.6" d="m15 24 2-1"/>
    <path fill="none" stroke={white} strokeWidth="3" d="M10 14q-4-3 0-7m7 6q-4-4 0-9"/>
  </>,
  wash:<>
    <path fill={blue} d="M4 26h32c-1 14-31 14-32 0Z"/>
    <path fill={ice} d="M4 20h32c-1 14-31 14-32 0Z"/>
    <path fill={white} d="M4 15h32c-1 13-31 13-32 0Z"/>
    <ellipse fill={white} cx="20" cy="15" rx="16" ry="5.5"/>
    <path fill="none" stroke={blue} d="M11 15q5-3 12-2"/>
    <path fill={sun} strokeWidth="1.6" d="M29 2q1 6 7 7-6 1-7 7-1-6-7-7 6-1 7-7Z"/>
  </>,
  brush:<g transform="rotate(8 20 20)">
    <path fill={blue} d="M13 5h15q6 0 6 6v18H13Z"/>
    <path fill="var(--atlas-foam)" d="M28 5q-5 0-5 6v23H6V11q0-6 6-6Z"/>
    <path stroke="var(--atlas-azure)" strokeWidth="3" d="M8 26h13m5-4h6"/>
    <path stroke={blue} fill="none" d="M9 13q0-4 4-4"/>
    <path fill={sun} strokeWidth="1.4" d="m15 13 1.5 3 3.5.5-2.5 2.5.5 3-3-1.5-3 1.5.5-3-2.5-2.5 3.5-.5Z"/>
  </g>,
  sleep:<>
    <rect x="4" y="7" width="32" height="28" rx="6" fill={blue}/>
    <path fill="none" stroke={ice} strokeWidth="1.5" d="m5 25 10 9M6 15l20 19M5 32l16-17m-5 20 19-17"/>
    <path fill={white} d="M5 17q-5-11 3-12 9-2 16 1l8-1q6 0 4 10-8 3-17 0-8-2-14 2Z"/>
    <path fill={sun} strokeWidth="1.6" d="M26 17q-2 9 8 9a7 7 0 1 1-8-9Z"/>
  </>,
}

export function HelpBadge({action}:{action:Action}){
  return <svg key={action} className="dshc-home-help-badge" viewBox="0 0 40 40" aria-hidden="true"
    focusable="false" pointerEvents="none" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round">
    {icons[action]}
  </svg>
}
