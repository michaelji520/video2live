import { defineConfig } from 'vite';

export default defineConfig({
  // 没有 Vite 插件依赖，构建走默认即可。
  // 唯一显式设定的是 target：Vite 6 默认从 'modules' 改成了
  // 'baseline-widely-available'（约 Chrome 107+），而本项目只需要
  // WebCodecs（Chrome 94 起），所以压回 es2020，别把兼容面收窄了。
  build: {
    target: 'es2020',
  },
});
