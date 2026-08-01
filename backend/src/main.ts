import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as express from 'express';
import { NextFunction, Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { AppModule } from './app.module';
import { appConfig } from './config/app.config';
import { ApiExceptionFilter } from './filters/api-exception.filter';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useGlobalFilters(new ApiExceptionFilter());

  // ---------- 静态资源 ----------

  // 1. 前端构建产物（SPA，对应原 Spring 的 static/ 目录）
  if (fs.existsSync(appConfig.staticDir)) {
    app.useStaticAssets(appConfig.staticDir, { index: 'index.html' });
  } else {
    console.warn(`[STATIC] Frontend dist not found at ${appConfig.staticDir}, serving API only.`);
  }

  // 2. 本地媒体缓存（对应原 LocalResourceConfig 的 /media/** 映射）
  if (!fs.existsSync(appConfig.cacheDir)) {
    fs.mkdirSync(appConfig.cacheDir, { recursive: true });
  }
  app.use('/media', express.static(appConfig.cacheDir));

  // 3. SPA 回退（对应原 SpaRedirectController）：
  //    单段路径、不含点、且不是 ws/api/proxy 开头 -> 返回 index.html
  app.use((req: Request, res: Response, next: NextFunction) => {
    const segment = req.path.startsWith('/') ? req.path.substring(1) : req.path;
    if (segment === '' || segment.includes('.') || segment.includes('/')) {
      return next();
    }
    if (/^(ws|api|proxy)/.test(segment)) {
      return next();
    }
    res.sendFile(path.join(appConfig.staticDir, 'index.html'), (err) => {
      if (err) next(err);
    });
  });

  // ---------- 启动 ----------
  await app.listen(appConfig.port, appConfig.host);
  console.log(`Music Party backend listening on http://${appConfig.host}:${appConfig.port}`);
}

void bootstrap();
