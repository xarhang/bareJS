/**
 * AWS Lambda Example (API Gateway HTTP API v2, REST API v1 & ALB)
 * Export `handler` in your Lambda bundle (~2.4 KB adapter, zero core bloat)
 */
import { BareJS, cors, securityHeaders } from 'barejs/edge';
import { etag } from 'barejs/etag';
import { awsLambda } from 'barejs/aws-lambda';

const app = new BareJS()
  .use(securityHeaders(), cors(), etag())
  .get('/hello/:name', (ctx) => ({
    message: `Hello, ${ctx.params.name}!`,
    requestId: ctx.requestId
  }))
  .post('/echo', async (ctx) => ({
    received: await ctx.jsonBody()
  }));

export const handler = awsLambda(app);
