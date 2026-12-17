/**
 * Odo boot loader — the orbiting-eye face loader (community design, recreated
 * without styled-components). Two eyes ride a circular orbit while a smiling
 * arc draws itself, rendered in two Odo blues split vertically by a gradient
 * mask. All motion lives in the `odoBoot*` keyframes in globals.css.
 */
export function OdoBootFace({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 128 128"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        {/* The eyes are animated circles used as a moving clip shape */}
        <clipPath id="odo-boot-eyes">
          <circle
            className="odo-boot-eye1"
            cx={64}
            cy={64}
            r={8}
            transform="rotate(-40 64 64) translate(0 -56)"
          />
          <circle
            className="odo-boot-eye2"
            cx={64}
            cy={64}
            r={8}
            transform="rotate(40 64 64) translate(0 -56)"
          />
        </clipPath>
        <linearGradient id="odo-boot-grad" x1={0} y1={0} x2={0} y2={1}>
          <stop offset="0%" stopColor="#000" />
          <stop offset="100%" stopColor="#fff" />
        </linearGradient>
        <mask id="odo-boot-mask">
          <rect x={0} y={0} width={128} height={128} fill="url(#odo-boot-grad)" />
        </mask>
      </defs>

      <g strokeDasharray="175.93 351.86" strokeWidth={12} strokeLinecap="round">
        {/* Upper tint (light Odo blue) */}
        <g>
          <rect clipPath="url(#odo-boot-eyes)" height={64} width={128} fill="#7BA6FF" />
          <g stroke="#7BA6FF" fill="none">
            <circle
              className="odo-boot-mouth1"
              cx={64}
              cy={64}
              r={56}
              transform="rotate(180 64 64)"
            />
            <circle
              className="odo-boot-mouth2"
              cx={64}
              cy={64}
              r={56}
              transform="rotate(0 64 64)"
            />
          </g>
        </g>
        {/* Lower tint (brand Odo blue), masked to the bottom half */}
        <g mask="url(#odo-boot-mask)">
          <rect clipPath="url(#odo-boot-eyes)" height={64} width={128} fill="#426DF5" />
          <g stroke="#426DF5" fill="none">
            <circle
              className="odo-boot-mouth1"
              cx={64}
              cy={64}
              r={56}
              transform="rotate(180 64 64)"
            />
            <circle
              className="odo-boot-mouth2"
              cx={64}
              cy={64}
              r={56}
              transform="rotate(0 64 64)"
            />
          </g>
        </g>
      </g>
    </svg>
  );
}
