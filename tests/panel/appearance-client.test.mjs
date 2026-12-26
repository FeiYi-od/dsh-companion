import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadAppearance, saveAppearance } from '../../client/design-system/appearance/appearance.ts'
import { APPEARANCE_IMAGES } from '../../client/design-system/themes/assets.generated.ts'
import { DEFAULT_APPEARANCE, PRESET_IDS, resolveAppearance } from '../../client/design-system/themes/presets.ts'

test('illustrations remain visible across glass tiers and respect transparency preferences', () => {
  const input = { preset: 'garden', mode: 'light' }
  const full = resolveAppearance({ ...input, glass: 'full' })
  for (const glass of ['reduced', 'solid']) {
    const resolved = resolveAppearance({ ...input, glass })
    assert.equal(resolved.usesImage, true)
    assert.equal(resolved.style['--dshc-preset-image'], full.style['--dshc-preset-image'])
  }
  const dark = resolveAppearance({ preset: 'nightSky', mode: 'dark', glass: 'reduced' })
  const accessible = resolveAppearance({ preset: 'nightSky', mode: 'dark', glass: 'reduced', forceGradient: true })
  assert.equal(accessible.usesImage, false)
  assert.equal(accessible.style['--dshc-scene-base'], dark.style['--dshc-scene-base'])
  assert.equal(resolveAppearance({ preset: 'nightSky', mode: 'light', glass: 'reduced' }).usesImage, false)
  const oceanLight = resolveAppearance({ preset: 'oceanGlass', mode: 'light', glass: 'full' })
  const oceanDark = resolveAppearance({ preset: 'oceanGlass', mode: 'dark', glass: 'full' })
  assert.equal(oceanLight.usesImage, true)
  assert.equal(oceanDark.usesImage, true)
  assert.notEqual(oceanLight.style['--dshc-preset-image'], oceanDark.style['--dshc-preset-image'])
  assert.equal(resolveAppearance({ preset: 'oceanGlass', mode: 'dark', glass: 'full', forceGradient: true }).usesImage, false)
})

test('Cobalt Lace is the default and uses distinct light and dark illustrations', () => {
  assert.equal(PRESET_IDS[0], 'cobaltLace')
  assert.equal(DEFAULT_APPEARANCE.preset, 'cobaltLace')
  assert.equal(resolveAppearance({ ...DEFAULT_APPEARANCE, preset: 'unknown' }).preset, 'cobaltLace')

  const cases = [
    ['light', APPEARANCE_IMAGES.cobaltLaceLight, '0.46'],
    ['dark', APPEARANCE_IMAGES.cobaltLaceDark, '0.54'],
  ]
  assert.ok(cases[0][1].dataUrl !== cases[1][1].dataUrl)
  for (const [mode, asset, opacity] of cases) {
    const input = { ...DEFAULT_APPEARANCE, mode }
    const resolved = resolveAppearance(input)
    assert.equal(resolved.usesImage, true)
    assert.ok(resolved.style['--dshc-preset-image'] === `url("${asset.dataUrl}")`, `wrong image for ${mode} mode`)
    assert.equal(resolved.style['--dshc-preset-image-opacity'], opacity)
    assert.equal(resolved.style['--dshc-preset-image-9x19'], 'var(--dshc-preset-image)')

    const gradient = resolveAppearance({ ...input, forceGradient: true })
    assert.equal(gradient.usesImage, false)
    assert.equal(gradient.style['--dshc-preset-image'], 'none')
    assert.equal(gradient.style['--dshc-scene-base'], resolved.style['--dshc-scene-base'])
  }
})

test('legacy filenames fall back to the scene while custom raster data remains supported', () => {
  const input = { preset: 'dawn', mode: 'light', glass: 'full' }
  const scene = resolveAppearance(input)
  const legacy = resolveAppearance({ ...input, customBackground: '11111111-2222-3333-4444-555555555555.png' })
  assert.equal(legacy.style['--dshc-preset-image'], scene.style['--dshc-preset-image'])
  assert.equal(legacy.style['--dshc-preset-image-9x19'], scene.style['--dshc-preset-image-9x19'])

  const customBackground = 'data:image/png;base64,iVBORw0KGgo='
  const custom = resolveAppearance({ ...input, customBackground })
  assert.equal(custom.style['--dshc-preset-image'], `url("${customBackground}")`)
  assert.equal(custom.style['--dshc-preset-image-9x19'], 'var(--dshc-preset-image)')
  assert.equal(resolveAppearance({ ...input, customBackground, forceGradient: true }).usesImage, false)
})

test('a remount waits for rapid preset saves to finish in click order', async () => {
  const first = { preset: 'garden', mode: 'light', glass: 'reduced' }
  const last = { preset: 'nightSky', mode: 'dark', glass: 'solid' }
  const releaseFirst = Promise.withResolvers()
  const firstStarted = Promise.withResolvers()
  const calls = []
  let stored
  const transport = {
    kind: 'ipc',
    async invoke(path, state) {
      if (path === 'appearance/save') {
        calls.push(state.preset)
        if (state.preset === first.preset) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        stored = state
      } else {
        calls.push(path)
      }
      return { data: stored }
    },
  }

  const earlier = saveAppearance(transport, first)
  const newer = saveAppearance(transport, last)
  const reloaded = loadAppearance(transport)
  await firstStarted.promise
  try {
    assert.deepEqual(calls, [first.preset])
  } finally {
    releaseFirst.resolve()
  }
  assert.deepEqual(await Promise.all([earlier, newer]), [{ savedRemotely: true }, { savedRemotely: true }])
  assert.deepEqual((await reloaded).state, { ...last, glass: 'reduced', customBackground: undefined })
  assert.deepEqual(calls, [first.preset, last.preset, 'appearance/get'])
})

test('font family and font scale preferences resolve and preserve valid values', () => {
  const custom = resolveAppearance({
    preset: 'cobaltLace',
    mode: 'light',
    glass: 'full',
    fontFamily: 'serif',
    fontScale: 'comfortable',
  })
  assert.equal(custom.fontFamily, 'serif')
  assert.equal(custom.fontScale, 'comfortable')

  const fallback = resolveAppearance({ preset: 'cobaltLace', mode: 'dark', glass: 'full' })
  assert.equal(fallback.fontFamily, 'sans')
  assert.equal(fallback.fontScale, 'standard')
})
