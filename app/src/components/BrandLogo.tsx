import React from 'react'
import { Image, StyleProp, ImageStyle } from 'react-native'

/**
 * BrandLogo — a real company/provider/language mark, bare (no tile, no tint),
 * from the 72 px PNGs in assets/logos/. `<BrandLogo id="github" size={20} />`.
 * `BrandId` is a union of the committed ids, so a typo fails typecheck.
 */
export const BRAND_LOGOS = {
  alpinelinux: require('../../assets/logos/alpinelinux.png'),
  anthropic: require('../../assets/logos/anthropic.png'),
  cmake: require('../../assets/logos/cmake.png'),
  context7: require('../../assets/logos/context7.png'),
  debian: require('../../assets/logos/debian.png'),
  deepseek: require('../../assets/logos/deepseek.png'),
  deepwiki: require('../../assets/logos/deepwiki.png'),
  docker: require('../../assets/logos/docker.png'),
  ffmpeg: require('../../assets/logos/ffmpeg.png'),
  git: require('../../assets/logos/git.png'),
  github: require('../../assets/logos/github.png'),
  glm: require('../../assets/logos/glm.png'),
  go: require('../../assets/logos/go.png'),
  googlegemini: require('../../assets/logos/googlegemini.png'),
  imagemagick: require('../../assets/logos/imagemagick.png'),
  kimi: require('../../assets/logos/kimi.png'),
  linear: require('../../assets/logos/linear.png'),
  meta: require('../../assets/logos/meta.png'),
  mistralai: require('../../assets/logos/mistralai.png'),
  modelcontextprotocol: require('../../assets/logos/modelcontextprotocol.png'),
  nodedotjs: require('../../assets/logos/nodedotjs.png'),
  notion: require('../../assets/logos/notion.png'),
  npm: require('../../assets/logos/npm.png'),
  nvidia: require('../../assets/logos/nvidia.png'),
  ollama: require('../../assets/logos/ollama.png'),
  openai: require('../../assets/logos/openai.png'),
  opencode: require('../../assets/logos/opencode.png'),
  openjdk: require('../../assets/logos/openjdk.png'),
  openrouter: require('../../assets/logos/openrouter.png'),
  pnpm: require('../../assets/logos/pnpm.png'),
  postgresql: require('../../assets/logos/postgresql.png'),
  puppeteer: require('../../assets/logos/puppeteer.png'),
  python: require('../../assets/logos/python.png'),
  qwen: require('../../assets/logos/qwen.png'),
  redis: require('../../assets/logos/redis.png'),
  rust: require('../../assets/logos/rust.png'),
  sentry: require('../../assets/logos/sentry.png'),
  sqlite: require('../../assets/logos/sqlite.png'),
  typescript: require('../../assets/logos/typescript.png'),
  ubuntu: require('../../assets/logos/ubuntu.png'),
  yarn: require('../../assets/logos/yarn.png'),
} as const

/** Every committed brand logo id. */
export type BrandId = keyof typeof BRAND_LOGOS

export function BrandLogo({
  id,
  size = 20,
  style,
}: {
  id: BrandId
  size?: number
  style?: StyleProp<ImageStyle>
}) {
  return (
    <Image
      source={BRAND_LOGOS[id]}
      resizeMode="contain"
      style={[{ width: size, height: size }, style]}
    />
  )
}
