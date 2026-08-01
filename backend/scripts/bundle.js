/**
 * 将编译后的后端打包为单个 server.cjs（供 Windows 启动器内嵌）。
 * 使用 esbuild 打包 tsc 产物，输出 dist-bundle/server.cjs。
 */
const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');

const outDir = path.resolve(__dirname, '..', 'dist-bundle');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

esbuild
  .build({
    entryPoints: [path.resolve(__dirname, '..', 'dist', 'main.js')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    outfile: path.join(outDir, 'server.cjs'),
    format: 'cjs',
    sourcemap: false,
    minify: false,
    banner: { js: '/* Music Party backend bundle */' },
    // NestJS 可选依赖（运行时通过 optionalRequire/loadPackage 容错加载，
    // 我们不使用这些功能，保持 external 使 require 失败被 try/catch 吞掉）
    external: ['class-transformer', 'class-validator', '@nestjs/websockets', '@nestjs/microservices'],
  })
  .then(() => {
    const size = fs.statSync(path.join(outDir, 'server.cjs')).size;
    console.log(`[bundle] server.cjs generated (${(size / 1024 / 1024).toFixed(2)} MB)`);
  })
  .catch((err) => {
    console.error('[bundle] failed:', err.message);
    process.exit(1);
  });
