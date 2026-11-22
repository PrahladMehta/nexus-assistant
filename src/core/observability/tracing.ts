import { SpanStatusCode, context, trace, type Attributes, type Span } from '@opentelemetry/api';
import type { RequestHandler } from 'express';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { currentObs, withObs } from './context.js';

const tracer = () => trace.getTracer('jarvis');

let provider: NodeTracerProvider | null = null;

/**
 * Registers an OTLP/HTTP exporter when an endpoint is configured. Without it the
 * OpenTelemetry API is a no-op, so instrumented code costs nothing.
 */
export function setupTracing(opts: {
  endpoint?: string;
  serviceName: string;
  environment: string;
  headers?: Record<string, string>;
}): void {
  if (!opts.endpoint || provider) return;
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': opts.serviceName,
      'deployment.environment': opts.environment,
    }),
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({
          url: `${opts.endpoint.replace(/\/$/, '')}/v1/traces`,
          headers: opts.headers,
        }),
      ),
    ],
  });
  provider.register();
}

/** Flushes buffered spans (call before a serverless invocation ends). */
export async function flushTracing(): Promise<void> {
  await provider?.forceFlush().catch(() => undefined);
}

/**
 * Runs `fn` inside a span carrying the current correlation ids. Errors mark the span
 * failed and are re-thrown. Attribute values must never contain secrets or content.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const obs = currentObs();
  return tracer().startActiveSpan(
    name,
    {
      attributes: {
        ...attributes,
        ...(obs.requestId ? { 'jarvis.request_id': obs.requestId } : {}),
        ...(obs.runId ? { 'jarvis.run_id': obs.runId } : {}),
      },
    },
    async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error)?.message?.slice(0, 200),
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

/**
 * One span per HTTP request (method + matched route, status), and a correlation context
 * so logs, audit rows, agent runs and LLM calls share the request id.
 */
export function httpTracing(onFinish?: () => void): RequestHandler {
  return (req, res, next) => {
    withObs({ requestId: String(req.id ?? '') }, () => {
      const span = tracer().startSpan(`HTTP ${req.method}`, {
        attributes: {
          'http.request.method': req.method,
          'jarvis.request_id': String(req.id ?? ''),
        },
      });
      res.on('finish', () => {
        const route = req.route?.path ? `${req.baseUrl}${String(req.route.path)}` : 'unmatched';
        span.updateName(`HTTP ${req.method} ${route}`);
        span.setAttributes({ 'http.route': route, 'http.response.status_code': res.statusCode });
        if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        onFinish?.();
      });
      context.with(trace.setSpan(context.active(), span), next);
    });
  };
}
