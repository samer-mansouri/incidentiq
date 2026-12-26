import type { Config } from "tailwindcss";

const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

/**
 * Colours resolve to the CSS variables in globals.css, so one class works in
 * both themes. Components never use raw palette classes such as `slate-500`.
 */
const config: Config = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    colors: {
      transparent: "transparent",
      current: "currentColor",
      canvas: token("canvas"),
      sunken: token("sunken"),
      surface: token("surface"),
      raised: token("raised"),
      line: { DEFAULT: token("line"), strong: token("line-strong") },
      ink: { DEFAULT: token("ink"), 2: token("ink-2"), 3: token("ink-3") },
      accent: { DEFAULT: token("accent"), fg: token("accent-fg"), soft: token("accent-soft") },
      critical: { DEFAULT: token("critical"), soft: token("critical-soft") },
      serious: { DEFAULT: token("serious"), soft: token("serious-soft") },
      warning: { DEFAULT: token("warning"), soft: token("warning-soft") },
      ok: { DEFAULT: token("ok"), soft: token("ok-soft") },
      info: { DEFAULT: token("info"), soft: token("info-soft") },
    },
    fontSize: {
      "2xs": ["0.6875rem", { lineHeight: "1rem" }],
      xs: ["0.75rem", { lineHeight: "1.125rem" }],
      sm: ["0.8125rem", { lineHeight: "1.25rem" }],
      base: ["0.875rem", { lineHeight: "1.375rem" }],
      md: ["0.9375rem", { lineHeight: "1.375rem" }],
      lg: ["1.0625rem", { lineHeight: "1.5rem" }],
      xl: ["1.25rem", { lineHeight: "1.625rem" }],
      "2xl": ["1.625rem", { lineHeight: "2rem" }],
    },
    borderRadius: { none: "0", sm: "3px", DEFAULT: "4px", md: "6px", full: "9999px" },
    boxShadow: {
      none: "none",
      pop: "0 1px 2px rgb(var(--shadow) / 0.12), 0 8px 24px -6px rgb(var(--shadow) / 0.28)",
    },
    extend: {
      fontFamily: {
        sans: ["IBM Plex Sans", "system-ui", "-apple-system", "sans-serif"],
        mono: ["IBM Plex Mono", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      keyframes: {
        "fade-in": { from: { opacity: "0" }, to: { opacity: "1" } },
        "slide-in": { from: { transform: "translateX(24px)", opacity: "0" }, to: { transform: "none", opacity: "1" } },
      },
      animation: {
        "fade-in": "fade-in 120ms ease-out",
        "slide-in": "slide-in 160ms ease-out",
      },
    },
  },
  plugins: [],
};

export default config;
