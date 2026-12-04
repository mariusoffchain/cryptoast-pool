import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import * as bitcoinjs from 'bitcoinjs-lib';
import { useContainer } from 'class-validator';
import { readFileSync } from 'fs';
import * as ecc from 'tiny-secp256k1';

import { AppModule } from './app.module';
import { RewardSplitService } from './reward/reward-split.service';
import { markShuttingDown } from './shutdown';

async function bootstrap() {

  if (process.env.API_PORT == null) {
    console.error('It appears your environment is not configured, create and populate an .env file.');
    return;
  }

  let options = {};
  const secure = process.env.API_SECURE?.toLowerCase() == 'true';
  if (secure) {
    const currentDirectory = process.cwd();
    options = {
      https: {
        key: readFileSync(`${currentDirectory}/secrets/key.pem`),
        cert: readFileSync(`${currentDirectory}/secrets/cert.pem`),
      }
    };
  }

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(options));
  app.setGlobalPrefix('api')
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      //forbidNonWhitelisted: true,
      //forbidUnknownValues: true
    }),
  );

  // Write the share ledger before leaving: without this every restart loses up to 10 s of shares.
  let stopping = false;
  const stop = async () => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`Stopping services`);
    markShuttingDown();
    try {
      await Promise.race([
        app.get(RewardSplitService).onModuleDestroy(),
        new Promise(resolve => setTimeout(resolve, 7000)),
      ]);
    } catch (e) {
      console.error('Ledger not flushed on shutdown', e);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());

  // One failing connection must not take the pool down with it.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection', reason);
  });

  // The API has no accounts. Reading stays open to the local network and the relay; anything that changes
  // the pool (notification targets, key rotation, share injection) is only served to the machine itself.
  app.getHttpAdapter().getInstance().addHook('onRequest', (request, reply, done) => {
    const ip = String(request.ip || '');
    const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const readOnly = request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS';
    if (!local && !readOnly) {
      reply.code(403).send({ statusCode: 403, message: 'Only available from the pool host' });
      return;
    }
    done();
  });

  app.enableCors();
  useContainer(app.select(AppModule), { fallbackOnErrors: true });

  //Taproot
  bitcoinjs.initEccLib(ecc);

  await app.listen(process.env.API_PORT, '0.0.0.0', (err, address) => {
    console.log(`API listening on ${address}`);
  });

}

bootstrap();
