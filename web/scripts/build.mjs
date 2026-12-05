import {buildNext} from './build-next.mjs';

process.exitCode=await buildNext(false);
