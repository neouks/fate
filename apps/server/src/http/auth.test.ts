import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import test from 'node:test';
import type {FastifyRequest} from 'fastify';
import {currentUser,extractToken,signJWT,verifyJWT} from './auth.js';

const key='synthetic-key-for-auth-rename-tests';

function historicalToken(subject:string,exp:number) {
 const json=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
 const input=json({alg:'HS256',typ:'JWT'})+'.'+json({sub:subject,exp});
 return input+'.'+createHmac('sha256',key).update(input).digest('base64url');
}

test('FATE issues the new identity and accepts valid existing sessions',()=>{
 const token=signJWT(key);
 const claim=JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
 assert.equal(claim.sub,'FATE');
 assert.equal(currentUser().username,'fate');
 assert.ok(verifyJWT(token,key));
 const now=Math.floor(Date.now()/1000);
 assert.ok(verifyJWT(historicalToken('SERIES',now+300),key));
 assert.equal(verifyJWT(historicalToken('SERIES',now-1),key),false);
 assert.equal(verifyJWT(historicalToken('OTHER',now+300),key),false);
 assert.equal(verifyJWT(token,'wrong-key'),false);
});

test('FATE authentication transports take precedence over legacy aliases',()=>{
 const request=(headers:Record<string,string>,query={})=>({headers,query}) as FastifyRequest;
 assert.equal(extractToken(request({'x-fate-token':'new','x-series-token':'old'})),'new');
 assert.equal(extractToken(request({'x-fate-token':'',cookie:'fate_token=cookie'})),'cookie');
 assert.equal(extractToken(request({'x-series-token':'old'})),'old');
 assert.equal(extractToken(request({cookie:'series_token=old; fate_token=new'})),'new');
 assert.equal(extractToken(request({cookie:'series_token=old'})),'old');
 assert.equal(extractToken(request({cookie:'fate_token=cookie'},{token:'event-stream'})),'event-stream');
 assert.equal(extractToken(request({authorization:'Bearer bearer','x-fate-token':'header'})),'bearer');
});
