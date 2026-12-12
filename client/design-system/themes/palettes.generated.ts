/**
 * 风格预设调色板（**生成产物，勿手改**）
 *
 * 由 `scripts/build-appearance-palettes.mjs` 生成。这里是唯一允许出现颜色字面量的地方之一
 * （与 `tokens.css` 同级：都是"声明"，不是组件使用处）。
 *
 * 每套预设包含亮色、暗色和同风格的无图备用调色板。
 */

export interface PaletteSet {
  readonly swatch: readonly [string, string]
  readonly light: { readonly scene: readonly [string, string, string]; readonly base: string; readonly accent: string; readonly accentSoft: string }
  readonly dark: { readonly scene: readonly [string, string, string]; readonly base: string; readonly accent: string; readonly accentSoft: string }
  readonly fallback: { readonly scene: readonly [string, string, string]; readonly base: string; readonly accent: string; readonly accentSoft: string }
}

export const PRESET_PALETTES = {
  cobaltLace: {
    swatch: ["rgba(61,107,200,0.96)","rgba(167,174,250,0.95)"] as const,
    light: {
      "scene": [
        "rgba(140,180,248,0.48)",
        "rgba(167,174,250,0.38)",
        "rgba(248,250,255,0.62)"
      ],
      "base": "linear-gradient(155deg, #F4F7FE 0%, #EDF2FC 48%, #F6F8FF 100%)",
      "accent": "rgba(61,107,200,0.18)",
      "accentSoft": "rgba(61,107,200,0.10)"
    },
    dark: {
      "scene": [
        "rgba(61,107,200,0.34)",
        "rgba(125,136,240,0.30)",
        "rgba(26,42,84,0.42)"
      ],
      "base": "linear-gradient(155deg, #0A1022 0%, #101A36 48%, #0B1328 100%)",
      "accent": "rgba(125,136,240,0.28)",
      "accentSoft": "rgba(125,136,240,0.15)"
    },
    fallback: {
      "scene": [
        "rgba(140,180,248,0.48)",
        "rgba(167,174,250,0.38)",
        "rgba(248,250,255,0.62)"
      ],
      "base": "linear-gradient(155deg, #F4F7FE 0%, #EDF2FC 48%, #F6F8FF 100%)",
      "accent": "rgba(61,107,200,0.18)",
      "accentSoft": "rgba(61,107,200,0.10)"
    },
  },
  sunlit: {
    swatch: ["rgba(255,240,220,0.90)","rgba(214,205,255,0.90)"] as const,
    light: {
      "scene": [
        "rgba(255,240,220,0.55)",
        "rgba(214,205,255,0.42)",
        "rgba(200,230,255,0.35)"
      ],
      "base": "linear-gradient(160deg, #EEF2F8 0%, #F3EEF7 45%, #EAF0F6 100%)",
      "accent": "rgba(42,111,224,0.16)",
      "accentSoft": "rgba(42,111,224,0.10)"
    },
    dark: {
      "scene": [
        "rgba(120,96,64,0.28)",
        "rgba(72,64,120,0.30)",
        "rgba(40,60,90,0.28)"
      ],
      "base": "linear-gradient(160deg, #12100E 0%, #14121C 45%, #0D1119 100%)",
      "accent": "rgba(255,196,120,0.20)",
      "accentSoft": "rgba(255,196,120,0.12)"
    },
    fallback: {
      "scene": [
        "rgba(255,240,220,0.50)",
        "rgba(214,205,255,0.40)",
        "rgba(200,230,255,0.32)"
      ],
      "base": "linear-gradient(160deg, #EEF2F8 0%, #F3EEF7 45%, #EAF0F6 100%)",
      "accent": "rgba(42,111,224,0.16)",
      "accentSoft": "rgba(42,111,224,0.10)"
    },
  },
  nightSky: {
    swatch: ["rgba(24,32,64,0.95)","rgba(74,60,122,0.95)"] as const,
    light: {
      "scene": [
        "rgba(198,212,255,0.45)",
        "rgba(214,205,255,0.38)",
        "rgba(190,230,255,0.35)"
      ],
      "base": "linear-gradient(160deg, #EFF3FB 0%, #F1EFFA 50%, #E9F1F8 100%)",
      "accent": "rgba(80,96,200,0.18)",
      "accentSoft": "rgba(80,96,200,0.10)"
    },
    dark: {
      "scene": [
        "rgba(40,56,120,0.40)",
        "rgba(74,60,122,0.38)",
        "rgba(24,72,96,0.34)"
      ],
      "base": "linear-gradient(160deg, #070B18 0%, #0B1024 45%, #08131C 100%)",
      "accent": "rgba(123,174,255,0.28)",
      "accentSoft": "rgba(123,174,255,0.16)"
    },
    fallback: {
      "scene": [
        "rgba(40,56,120,0.36)",
        "rgba(74,60,122,0.34)",
        "rgba(24,72,96,0.30)"
      ],
      "base": "linear-gradient(160deg, #070B18 0%, #0B1024 45%, #08131C 100%)",
      "accent": "rgba(123,174,255,0.26)",
      "accentSoft": "rgba(123,174,255,0.14)"
    },
  },
  garden: {
    swatch: ["rgba(206,224,196,0.95)","rgba(246,236,206,0.95)"] as const,
    light: {
      "scene": [
        "rgba(214,232,204,0.55)",
        "rgba(246,236,206,0.45)",
        "rgba(226,220,180,0.32)"
      ],
      "base": "linear-gradient(160deg, #F0F5EC 0%, #F6F1E4 48%, #EEF3E6 100%)",
      "accent": "rgba(86,140,86,0.18)",
      "accentSoft": "rgba(86,140,86,0.10)"
    },
    dark: {
      "scene": [
        "rgba(46,78,52,0.34)",
        "rgba(72,74,44,0.28)",
        "rgba(30,58,50,0.30)"
      ],
      "base": "linear-gradient(160deg, #0B1210 0%, #10150F 48%, #0A1310 100%)",
      "accent": "rgba(150,205,140,0.24)",
      "accentSoft": "rgba(150,205,140,0.14)"
    },
    fallback: {
      "scene": [
        "rgba(214,232,204,0.50)",
        "rgba(246,236,206,0.42)",
        "rgba(226,220,180,0.30)"
      ],
      "base": "linear-gradient(160deg, #F0F5EC 0%, #F6F1E4 48%, #EEF3E6 100%)",
      "accent": "rgba(86,140,86,0.18)",
      "accentSoft": "rgba(86,140,86,0.10)"
    },
  },
  oceanGlass: {
    swatch: ["rgba(116,204,224,0.95)","rgba(34,88,154,0.95)"] as const,
    light: {
      "scene": [
        "rgba(164,234,244,0.52)",
        "rgba(196,216,255,0.44)",
        "rgba(176,244,232,0.38)"
      ],
      "base": "linear-gradient(160deg, #EDF8FB 0%, #E7F3FC 50%, #EEF6FA 100%)",
      "accent": "rgba(26,138,168,0.20)",
      "accentSoft": "rgba(26,138,168,0.11)"
    },
    dark: {
      "scene": [
        "rgba(26,104,138,0.40)",
        "rgba(32,74,142,0.34)",
        "rgba(18,124,132,0.30)"
      ],
      "base": "linear-gradient(160deg, #07121E 0%, #0B1B2E 50%, #06101B 100%)",
      "accent": "rgba(96,212,232,0.26)",
      "accentSoft": "rgba(96,212,232,0.14)"
    },
    fallback: {
      "scene": [
        "rgba(164,234,244,0.46)",
        "rgba(196,216,255,0.38)",
        "rgba(176,244,232,0.32)"
      ],
      "base": "linear-gradient(160deg, #EDF8FB 0%, #E7F3FC 50%, #EEF6FA 100%)",
      "accent": "rgba(26,138,168,0.18)",
      "accentSoft": "rgba(26,138,168,0.10)"
    },
  },
  plain: {
    swatch: ["rgba(238,242,248,0.95)","rgba(228,234,244,0.95)"] as const,
    light: {
      "scene": [
        "rgba(255,255,255,0.45)",
        "rgba(236,240,246,0.40)",
        "rgba(226,232,240,0.32)"
      ],
      "base": "linear-gradient(160deg, #F4F6FA 0%, #F1F3F8 50%, #EDF1F6 100%)",
      "accent": "rgba(42,111,224,0.14)",
      "accentSoft": "rgba(42,111,224,0.08)"
    },
    dark: {
      "scene": [
        "rgba(40,48,64,0.30)",
        "rgba(32,38,52,0.28)",
        "rgba(24,30,42,0.26)"
      ],
      "base": "linear-gradient(160deg, #0C0F14 0%, #10141B 50%, #0B0E13 100%)",
      "accent": "rgba(123,174,255,0.20)",
      "accentSoft": "rgba(123,174,255,0.10)"
    },
    fallback: {
      "scene": [
        "rgba(255,255,255,0.40)",
        "rgba(236,240,246,0.36)",
        "rgba(226,232,240,0.30)"
      ],
      "base": "linear-gradient(160deg, #F4F6FA 0%, #F1F3F8 50%, #EDF1F6 100%)",
      "accent": "rgba(42,111,224,0.14)",
      "accentSoft": "rgba(42,111,224,0.08)"
    },
  },
  dawn: {
    swatch: ["rgba(205,209,210,0.90)","rgba(227,207,196,0.90)"] as const,
    light: {
      "scene": [
        "rgba(205,209,210,0.50)",
        "rgba(227,207,196,0.42)",
        "rgba(191,188,197,0.34)"
      ],
      "base": "linear-gradient(160deg, #E8EAEC 0%, #F0E4DC 48%, #E4E2E8 100%)",
      "accent": "rgba(196,150,120,0.18)",
      "accentSoft": "rgba(196,150,120,0.10)"
    },
    dark: {
      "scene": [
        "rgba(96,88,84,0.30)",
        "rgba(120,96,88,0.28)",
        "rgba(72,70,78,0.26)"
      ],
      "base": "linear-gradient(160deg, #14100E 0%, #171310 48%, #121014 100%)",
      "accent": "rgba(226,180,150,0.22)",
      "accentSoft": "rgba(226,180,150,0.12)"
    },
    fallback: {
      "scene": [
        "rgba(205,209,210,0.46)",
        "rgba(227,207,196,0.38)",
        "rgba(191,188,197,0.30)"
      ],
      "base": "linear-gradient(160deg, #E8EAEC 0%, #F0E4DC 48%, #E4E2E8 100%)",
      "accent": "rgba(196,150,120,0.16)",
      "accentSoft": "rgba(196,150,120,0.09)"
    },
  },
  dusk: {
    swatch: ["rgba(42,49,90,0.95)","rgba(160,127,123,0.95)"] as const,
    light: {
      "scene": [
        "rgba(120,132,180,0.44)",
        "rgba(196,168,158,0.40)",
        "rgba(78,96,135,0.32)"
      ],
      "base": "linear-gradient(160deg, #E4E8F2 0%, #F2E6E0 50%, #E0E4EE 100%)",
      "accent": "rgba(84,96,168,0.18)",
      "accentSoft": "rgba(84,96,168,0.10)"
    },
    dark: {
      "scene": [
        "rgba(42,49,90,0.42)",
        "rgba(160,127,123,0.30)",
        "rgba(78,96,135,0.36)"
      ],
      "base": "linear-gradient(160deg, #0A0C18 0%, #1A1520 48%, #0C1220 100%)",
      "accent": "rgba(150,160,230,0.24)",
      "accentSoft": "rgba(150,160,230,0.13)"
    },
    fallback: {
      "scene": [
        "rgba(120,132,180,0.40)",
        "rgba(196,168,158,0.34)",
        "rgba(78,96,135,0.28)"
      ],
      "base": "linear-gradient(160deg, #E4E8F2 0%, #F2E6E0 50%, #E0E4EE 100%)",
      "accent": "rgba(84,96,168,0.16)",
      "accentSoft": "rgba(84,96,168,0.09)"
    },
  },
  paper: {
    swatch: ["rgba(215,202,185,0.95)","rgba(228,218,204,0.95)"] as const,
    light: {
      "scene": [
        "rgba(215,202,185,0.50)",
        "rgba(228,218,204,0.44)",
        "rgba(205,196,182,0.36)"
      ],
      "base": "linear-gradient(160deg, #F2ECE2 0%, #F5EFE6 50%, #EFE8DE 100%)",
      "accent": "rgba(160,132,96,0.18)",
      "accentSoft": "rgba(160,132,96,0.10)"
    },
    dark: {
      "scene": [
        "rgba(96,86,72,0.30)",
        "rgba(110,98,82,0.28)",
        "rgba(80,72,62,0.26)"
      ],
      "base": "linear-gradient(160deg, #14110D 0%, #181510 50%, #12100C 100%)",
      "accent": "rgba(210,186,150,0.22)",
      "accentSoft": "rgba(210,186,150,0.12)"
    },
    fallback: {
      "scene": [
        "rgba(215,202,185,0.46)",
        "rgba(228,218,204,0.40)",
        "rgba(205,196,182,0.32)"
      ],
      "base": "linear-gradient(160deg, #F2ECE2 0%, #F5EFE6 50%, #EFE8DE 100%)",
      "accent": "rgba(160,132,96,0.16)",
      "accentSoft": "rgba(160,132,96,0.09)"
    },
  },
  jade: {
    swatch: ["rgba(202,217,209,0.95)","rgba(161,197,180,0.95)"] as const,
    light: {
      "scene": [
        "rgba(202,217,209,0.50)",
        "rgba(161,197,180,0.42)",
        "rgba(170,183,180,0.34)"
      ],
      "base": "linear-gradient(160deg, #E6EFEA 0%, #DCE9E2 50%, #E2EAE7 100%)",
      "accent": "rgba(86,140,120,0.18)",
      "accentSoft": "rgba(86,140,120,0.10)"
    },
    dark: {
      "scene": [
        "rgba(46,78,66,0.34)",
        "rgba(60,94,80,0.30)",
        "rgba(40,66,58,0.28)"
      ],
      "base": "linear-gradient(160deg, #0A1210 0%, #0E1714 50%, #08110F 100%)",
      "accent": "rgba(150,205,180,0.24)",
      "accentSoft": "rgba(150,205,180,0.14)"
    },
    fallback: {
      "scene": [
        "rgba(202,217,209,0.46)",
        "rgba(161,197,180,0.38)",
        "rgba(170,183,180,0.30)"
      ],
      "base": "linear-gradient(160deg, #E6EFEA 0%, #DCE9E2 50%, #E2EAE7 100%)",
      "accent": "rgba(86,140,120,0.16)",
      "accentSoft": "rgba(86,140,120,0.09)"
    },
  },
  ink: {
    swatch: ["rgba(205,196,188,0.95)","rgba(229,222,214,0.95)"] as const,
    light: {
      "scene": [
        "rgba(205,196,188,0.48)",
        "rgba(229,222,214,0.42)",
        "rgba(216,209,204,0.34)"
      ],
      "base": "linear-gradient(160deg, #EFEBE6 0%, #F4F0EB 50%, #ECE8E3 100%)",
      "accent": "rgba(120,112,104,0.18)",
      "accentSoft": "rgba(120,112,104,0.10)"
    },
    dark: {
      "scene": [
        "rgba(72,68,64,0.30)",
        "rgba(86,82,78,0.28)",
        "rgba(60,58,56,0.26)"
      ],
      "base": "linear-gradient(160deg, #101010 0%, #141414 50%, #0E0E0E 100%)",
      "accent": "rgba(190,184,178,0.22)",
      "accentSoft": "rgba(190,184,178,0.12)"
    },
    fallback: {
      "scene": [
        "rgba(205,196,188,0.44)",
        "rgba(229,222,214,0.38)",
        "rgba(216,209,204,0.30)"
      ],
      "base": "linear-gradient(160deg, #EFEBE6 0%, #F4F0EB 50%, #ECE8E3 100%)",
      "accent": "rgba(120,112,104,0.16)",
      "accentSoft": "rgba(120,112,104,0.09)"
    },
  },
  amber: {
    swatch: ["rgba(149,100,65,0.95)","rgba(248,236,205,0.95)"] as const,
    light: {
      "scene": [
        "rgba(200,168,120,0.46)",
        "rgba(248,236,205,0.44)",
        "rgba(149,100,65,0.28)"
      ],
      "base": "linear-gradient(160deg, #F5EEDF 0%, #FAF4E6 50%, #EFE4D2 100%)",
      "accent": "rgba(180,120,60,0.18)",
      "accentSoft": "rgba(180,120,60,0.10)"
    },
    dark: {
      "scene": [
        "rgba(120,78,44,0.36)",
        "rgba(149,100,65,0.30)",
        "rgba(90,60,36,0.30)"
      ],
      "base": "linear-gradient(160deg, #17100A 0%, #1C140C 50%, #120C08 100%)",
      "accent": "rgba(240,190,120,0.24)",
      "accentSoft": "rgba(240,190,120,0.13)"
    },
    fallback: {
      "scene": [
        "rgba(200,168,120,0.42)",
        "rgba(248,236,205,0.40)",
        "rgba(149,100,65,0.26)"
      ],
      "base": "linear-gradient(160deg, #F5EEDF 0%, #FAF4E6 50%, #EFE4D2 100%)",
      "accent": "rgba(180,120,60,0.16)",
      "accentSoft": "rgba(180,120,60,0.09)"
    },
  },
} as const satisfies Record<string, PaletteSet>
