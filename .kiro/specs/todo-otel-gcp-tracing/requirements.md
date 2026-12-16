# Requirements: Todo OpenTelemetry GCP Cloud Tracing PoC

## 1. Tracing and Observability

### Requirement 1.1: Trace ID Correlation Between Logs and Traces

**User Story**: As a developer debugging an issue, I want log entries to contain the same trace_id as the corresponding trace span, so that I can correlate logs with traces in GCP Cloud Trace.

**Acceptance Criteria**:
- For every HTTP request that results in at least one log entry, the log entry's `trace_id` field must match the `trace_id` of the span created for that HTTP request.
- The `@opentelemetry/instrumentation-pino` auto-instrumentation must inject `trace_id` and `span_id` into every Pino log entry when a span is active.
- Log entries without an active span must not contain `trace_id` or `span_id` fields.

### Requirement 1.2: Span Hierarchy for Database Operations

**User Story**: As a developer analyzing traces, I want database spans to appear as child spans of the route handler span, so that I can see the full request execution hierarchy in Cloud Trace.

**Acceptance Criteria**:
- Every database span created by the `pg` auto-instrumentation must be a child span of the Express route handler span for the request that triggered the database operation.
- Database spans must include attributes: `db.system=postgresql`, `db.statement`, `net.peer.name`, `net.peer.port`.
- The parent-child relationship must be established via OpenTelemetry context propagation.

### Requirement 1.3: All CRUD Endpoints Produce Traces

**User Story**: As a developer, I want every CRUD endpoint to produce a trace, so that I can monitor all API operations in Cloud Trace.

**Acceptance Criteria**:
- Each of the five CRUD endpoints (POST /todos, GET /todos, GET /todos/:id, PUT /todos/:id, DELETE /todos/:id) must produce at least one trace in Cloud Trace when called successfully.
- Each trace must include the correct HTTP method and route attributes (`http.method`, `http.route`, `http.status_code`).

### Requirement 1.4: Error Traces Include Exception Attributes

**User Story**: As a developer investigating errors, I want error traces to include exception information, so that I can diagnose failures from the trace alone.

**Acceptance Criteria**:
- When a request results in a 500 error (e.g., database unavailable), the corresponding trace span must include exception information via `recordException()`.
- The span status must be set to ERROR.
- The exception type and message must be recorded as span attributes or events.

### Requirement 1.5: Trace Context Propagation via W3C Traceparent

**User Story**: As a developer tracing requests across services, I want the application to honor incoming W3C trace context, so that distributed traces span multiple services correctly.

**Acceptance Criteria**:
- When a client sends a request with a `traceparent` header (W3C Trace Context format), the application's server span must continue the same trace rather than starting a new one.
- The server span must be a child of the propagated trace.
- The `trace_id` in Cloud Trace must match the `trace_id` from the incoming `traceparent` header.

### Requirement 1.6: No Traces Lost During Normal Operation

**User Story**: As a developer, I want all spans to be exported to Cloud Trace, so that I have complete visibility into application behavior.

**Acceptance Criteria**:
- Under normal operation (collector available, no memory pressure), every span created by the application must be exported to Cloud Trace within the batch export interval (default 5 seconds).
- The `BatchSpanProcessor` must buffer spans in memory and export them in batches.

## 2. Todo CRUD Operations

### Requirement 2.1: Create Todo

**User Story**: As a user, I want to create a new todo item, so that I can track my tasks.

**Acceptance Criteria**:
- POST /todos with a valid body (`title` required, 1-255 chars; `description` optional, nullable, max 1000 chars) must return HTTP 201 with the created todo as JSON.
- The created todo must include an auto-generated `id`, `completed` (default false), `created_at`, and `updated_at` timestamps.
- POST /todos with an empty or missing title must return HTTP 400 with an `ErrorResponse` (code: "VALIDATION_ERROR").
- POST /todos with a title exceeding 255 characters must return HTTP 400.
- The SQL INSERT must use parameterized queries to prevent SQL injection.

### Requirement 2.2: List Todos

**User Story**: As a user, I want to list all todo items, so that I can see my tasks.

**Acceptance Criteria**:
- GET /todos must return HTTP 200 with a JSON array of todo objects.
- The array must be ordered by `created_at` descending.
- An empty database must return an empty array (HTTP 200), not an error.

### Requirement 2.3: Get Todo by ID

**User Story**: As a user, I want to retrieve a specific todo by its ID, so that I can view its details.

**Acceptance Criteria**:
- GET /todos/:id with a valid ID that exists must return HTTP 200 with the todo as JSON.
- GET /todos/:id with a valid ID that does not exist must return HTTP 404 with an `ErrorResponse` (code: "NOT_FOUND").
- GET /todos/:id with a non-numeric or non-positive ID must return HTTP 400 with an `ErrorResponse` (code: "VALIDATION_ERROR").

### Requirement 2.4: Update Todo

**User Story**: As a user, I want to update an existing todo item, so that I can modify its details.

**Acceptance Criteria**:
- PUT /todos/:id with a valid ID and at least one updatable field (`title`, `description`, `completed`) must return HTTP 200 with the updated todo as JSON.
- The `updated_at` field must reflect the current time after update.
- PUT /todos/:id with a valid ID that does not exist must return HTTP 404.
- PUT /todos/:id with no updatable fields provided must return HTTP 400 (at least one field required).
- The update must be atomic (single SQL UPDATE statement with RETURNING clause).
- SQL must use parameterized queries with COALESCE for partial updates.

### Requirement 2.5: Delete Todo

**User Story**: As a user, I want to delete a todo item, so that I can remove completed or unwanted tasks.

**Acceptance Criteria**:
- DELETE /todos/:id with a valid ID that exists must return HTTP 204 with no response body.
- DELETE /todos/:id with a valid ID that does not exist must return HTTP 404.
- DELETE /todos/:id with a non-numeric or non-positive ID must return HTTP 400.

## 3. OpenTelemetry SDK Configuration

### Requirement 3.1: SDK Initialization Before Application Code

**User Story**: As a developer, I want the OpenTelemetry SDK to initialize before any application code loads, so that auto-instrumentation can patch libraries before they are used.

**Acceptance Criteria**:
- The tracing module must be loaded via `--require` flag before the application starts (e.g., `node --require ./tracing.js ./app.js`).
- The NodeSDK must be configured with a `BatchSpanProcessor` and OTLP gRPC exporter.
- `getNodeAutoInstrumentations()` must be registered, enabling automatic spans for Express, HTTP, pg, and Pino.
- Resource attributes must include `service.name` ("todo-api"), `service.version`, and `deployment.environment`.
- The `@opentelemetry/instrumentation-fs` instrumentation must be disabled to reduce noise.
- The resource must be built with `resourceFromAttributes()` from `@opentelemetry/resources` 2.x (replacing `new Resource()` from 1.x), and the same resource must be used for traces and metrics.

### Requirement 3.2: OTLP gRPC Export to Sidecar

**User Story**: As a developer, I want traces exported to the sidecar collector via OTLP gRPC, so that the collector can forward them to Cloud Trace.

**Acceptance Criteria**:
- The OTLP trace exporter must be configured to send traces to `localhost:4317` (sidecar collector).
- The exporter endpoint must be configurable via the `OTEL_EXPORTER_OTLP_ENDPOINT` environment variable.
- Trace export failures must not affect application availability.

### Requirement 3.3: Auto-Instrumentation Coverage

**User Story**: As a developer, I want automatic instrumentation for HTTP, Express, PostgreSQL, and Pino, so that I get tracing coverage without manual instrumentation code.

**Acceptance Criteria**:
- Express route handlers must produce server spans with `http.method`, `http.route`, and `http.status_code` attributes.
- HTTP client/server operations must produce spans automatically.
- PostgreSQL queries via `pg` must produce database spans with `db.system=postgresql` and `db.statement` attributes.
- Pino log entries must automatically include `trace_id` and `span_id` when a span is active.

## 4. Structured Logging

### Requirement 4.1: Pino Structured JSON Logging

**User Story**: As a developer, I want structured JSON logs sent to stdout, so that GKE can capture them and send to Cloud Logging.

**Acceptance Criteria**:
- All log output must be structured JSON written to stdout.
- Each log entry must include `severity` (string, e.g. "INFO"), `timestamp` (ISO 8601 string), `pid`, `hostname`, and `msg` fields — GCP Cloud Logging compatible format.
- Pino must be configured with `timestamp: pino.stdTimeFunctions.isoTime` to emit ISO 8601 timestamps instead of epoch milliseconds.
- Pino must be configured with a `formatters.level` function that maps the numeric level to a `severity` string (uppercase, e.g. "INFO", "WARNING", "ERROR").
- Pretty-print must be disabled in production (GKE) for Cloud Logging compatibility.
- Log level must be configurable via the `LOG_LEVEL` environment variable.

### Requirement 4.2: Pino Trace Context Injection

**User Story**: As a developer, I want trace context automatically injected into log entries, so that I can correlate logs with traces without manual code.

**Acceptance Criteria**:
- The `@opentelemetry/instrumentation-pino` auto-instrumentation must inject `trace_id`, `span_id`, and `trace_flags` into every log entry when a span is active.
- No manual code in the application is needed to add trace context to logs.
- Log entries produced outside of a span context must not contain trace fields.

## 5. Security

### Requirement 5.1: Parameterized SQL Queries

**User Story**: As a developer, I want all SQL queries to use parameterized inputs, so that the application is protected against SQL injection.

**Acceptance Criteria**:
- All SQL queries must use parameterized inputs (`$1`, `$2`, etc.) — no string concatenation for query construction.
- The `pg` library's parameterized query API must be used for all database operations.

### Requirement 5.2: Input Validation

**User Story**: As a developer, I want all request bodies validated before database operations, so that invalid or malicious data cannot reach the database.

**Acceptance Criteria**:
- All request bodies must be validated before any database operation.
- `title` must be a non-empty string, 1-255 characters.
- `description` if provided must be nullable, max 1000 characters.
- `completed` if provided must be a boolean.
- For updates, at least one field must be provided.
- Validation must not mutate the input parameter.
- Invalid input must result in HTTP 400 with descriptive error messages.

### Requirement 5.3: No Secrets in Code

**User Story**: As a developer, I want database credentials and configuration provided via environment variables, so that no secrets are hardcoded in the application.

**Acceptance Criteria**:
- Database credentials (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`) must be read from environment variables.
- No hardcoded credentials in application source code.
- In GKE, `DB_HOST` (the Cloud SQL private IP), `DB_PORT` (5432), `DB_NAME`, `DB_USER`, and `DB_PASSWORD` must be provided via Kubernetes Secrets/ConfigMap, not hardcoded.

## 6. GKE Deployment and Infrastructure

### Requirement 6.1: GKE Deployment with OTel Collector Sidecar

**User Story**: As a platform engineer, I want the OTel collector running as a sidecar in the same pod as the Todo API, so that traces can be collected locally and forwarded to Cloud Trace.

**Acceptance Criteria**:
- The OTel collector must run as a sidecar container in the same pod as the Todo API container.
- The pod must contain exactly two containers: the Todo API and the OTel collector sidecar.
- The collector must accept OTLP gRPC trace exports on `localhost:4317`.
- The collector must batch spans (batch size 512, timeout 5s) before exporting.
- The collector must add GCP-specific resource attributes (`cloud.platform=gcp_kubernetes_engine`).
- The collector must export traces to GCP Cloud Trace using the `googlecloud` exporter.

### Requirement 6.2: GKE Node Service Account Authentication

**User Story**: As a platform engineer, I want the collector to authenticate to Cloud Trace using the GKE node pool's service account, so that no key files or explicit credentials are needed.

**Acceptance Criteria**:
- The collector must use Application Default Credentials resolved from the node's service account via the metadata server.
- The GKE node pool's service account must have `roles/cloudtrace.agent`, and the node pool must have the `cloud-platform` (or `trace.append`) access scope.
- No explicit credentials or key files may be present in the collector config.
- If node service account authentication is misconfigured, the application must continue to function normally (tracing failure does not affect availability).

### Requirement 6.3: GKE Ingress and Service Configuration

**User Story**: As a platform engineer, I want a GKE Ingress and Service configured, so that external clients can reach the Todo API.

**Acceptance Criteria**:
- A GKE Ingress (HTTP LoadBalancer) must route external traffic to the Todo API service.
- A Kubernetes Service (ClusterIP :8080) must expose the Todo API within the cluster.
- The database is Cloud SQL for PostgreSQL, reached directly over its private IP (Private Service Access); the GKE cluster must be VPC-native and on the same VPC as, or able to reach, the Cloud SQL instance.
- No PostgreSQL workloads, volumes, or Services are deployed in the cluster.

## 7. Database

### Requirement 7.1: PostgreSQL Connection Pool

**User Story**: As a developer, I want a PostgreSQL connection pool, so that database connections are efficiently managed.

**Acceptance Criteria**:
- A `pg.Pool` must be created with configurable host, port, database, user, password, and max connections (pool size).
- The pool size must default to 10 connections.
- Connection lifecycle must be managed by the pool (connections created on demand, reused).
- The pool must be initialized before the Express application starts accepting requests.

### Requirement 7.2: Database Error Handling

**User Story**: As a developer, I want database errors handled gracefully, so that the application returns appropriate error responses and logs the errors with trace context.

**Acceptance Criteria**:
- Database connection errors must be caught by route handlers.
- Errors must be logged via Pino with the active `trace_id`.
- The active span must record the exception via `recordException()` and set status to ERROR.
- The response must be HTTP 500 with an `ErrorResponse` (code: "INTERNAL_ERROR", message: "Database error").
- The connection pool must automatically retry connections when PostgreSQL becomes available.

### Requirement 7.3: Database Schema and Migrations

**User Story**: As a developer, I want the database schema created automatically, so that the application can start with a fresh database.

**Acceptance Criteria**:
- The `todos` table must be created with columns: `id` (SERIAL PRIMARY KEY), `title` (VARCHAR(255) NOT NULL), `description` (TEXT), `completed` (BOOLEAN NOT NULL DEFAULT FALSE), `created_at` (TIMESTAMPTZ NOT NULL DEFAULT NOW()), `updated_at` (TIMESTAMPTZ NOT NULL DEFAULT NOW()).
- An index `idx_todos_completed` must be created on the `completed` column.
- Migrations must run on application startup before the HTTP server starts listening.
- Migration failure must prevent the application from starting (log error and exit).

## 8. HTTP Latency Metrics

### Requirement 8.1: HTTP Server Request Duration Histogram

**User Story**: As a developer, I want the duration of every HTTP request recorded as a histogram by the existing auto-instrumentation, so that I can analyze request latency without adding manual instrumentation code.

**Acceptance Criteria**:
- When an HTTP request to the Todo API completes, `@opentelemetry/instrumentation-http` must record one observation in the histogram `http.server.request.duration` with unit `s` (seconds).
- The application must not create manual metric instruments; the histogram must come from `instrumentation-http` loaded by `getNodeAutoInstrumentations()`.
- The todo-api container must set `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup` before `tracing.js` is loaded.
- With `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup`, HTTP server spans must keep the attributes required by Requirement 1.3 (`http.method`, `http.route`, `http.status_code`), and all existing tracing and log-correlation tests must pass.
- For every pair of collections, the `count` of each `http.server.request.duration` stream must increase by exactly the number of completed requests with that stream's attribute set.
- Every recorded duration must be `>= 0`; for each data point, `sum >= 0`, `min >= 0`, and `min <= max` when `count > 0`.
- For a request whose handler is delayed by a known `d` seconds, the recorded value must be `>= d` (seconds, not milliseconds).

### Requirement 8.2: Histogram Bucket and Drop Views

**User Story**: As a developer, I want explicit histogram buckets tuned for this API and out-of-scope metrics dropped, so that p95/p99 are accurate and Cloud Monitoring receives only the latency metric.

**Acceptance Criteria**:
- The MeterProvider must register exactly one View matching `http.server.request.duration` with an explicit-bucket histogram aggregation and boundaries `[0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75, 1, 2.5, 5, 10]` (seconds, strictly increasing, all > 0).
- Every exported `http.server.request.duration` data point must have `buckets.boundaries` equal to the configured list, `buckets.counts.length === boundaries.length + 1`, and `sum(buckets.counts) === count`.
- The MeterProvider must register Drop Views for `http.server.duration`, `http.client.*`, `db.client.*`, `nodejs.*`, and `v8js.*`.
- The set of metric names exported by the application must be a subset of `{http.server.request.duration}`.
- No View may set an attribute processor; the attribute set produced by `instrumentation-http` must pass through unchanged.
- `tracing.js` must export `buildMetricViews`, `createMetricReader`, `HTTP_SERVER_DURATION_BUCKETS`, and `METRIC_EXPORT_INTERVAL_MS` so that tests can assert the configuration without starting the SDK.

### Requirement 8.3: Bounded Metric Attributes

**User Story**: As a developer, I want metric attributes limited to low-cardinality values, so that the number of time series and the Cloud Monitoring cost stay bounded and no request data leaks into metric labels.

**Acceptance Criteria**:
- The attribute keys of every exported `http.server.request.duration` data point must be a subset of `{http.request.method, http.route, http.response.status_code, url.scheme, network.protocol.version}`.
- `http.request.method` must be a known HTTP method or `_OTHER`.
- When present, `http.route` must be a registered route template (`/todos` or `/todos/:id`). The value must never contain a concrete ID, a query string, or the raw request path.
- When a request matches no route, the data point must omit `http.route`.
- No URL path or query, client address, user agent, or todo field may appear as a metric attribute.

### Requirement 8.4: OTLP Metric Export to Sidecar

**User Story**: As a developer, I want metrics exported to the sidecar collector over the same OTLP gRPC endpoint as traces, so that metrics and traces share one collection path.

**Acceptance Criteria**:
- The SDK must register a `PeriodicExportingMetricReader` with an `OTLPMetricExporter` from `@opentelemetry/exporter-metrics-otlp-grpc`.
- The metric exporter URL must equal the trace exporter URL: `OTEL_EXPORTER_OTLP_ENDPOINT`, defaulting to `http://localhost:4317`.
- The reader must use `exportIntervalMillis` of 60000 (60 s).
- The reader's `exportTimeoutMillis` must be less than or equal to `exportIntervalMillis`.
- The exporter must use cumulative aggregation temporality.
- On SIGTERM, `sdk.shutdown()` must flush pending metric points once before the process exits.

### Requirement 8.5: Metric Export Failure Isolation

**User Story**: As a developer, I want metric export and setup failures isolated from request handling, so that a broken metrics path never affects application availability.

**Acceptance Criteria**:
- When the metrics endpoint is unreachable or a metric export fails, every request must return the same status and body it returns with metrics working, and the process must keep running.
- If a metrics component throws during construction, `initializeTracing()` must log the error and return `undefined` without throwing, and the application must still start.
- After a failed export, the next successful export must send cumulative totals, so request counts are not lost.

### Requirement 8.6: Collector Metrics Pipeline

**User Story**: As a platform engineer, I want the sidecar collector to forward metrics to Cloud Monitoring with GKE resource attributes, so that metrics are attached to the correct Kubernetes container.

**Acceptance Criteria**:
- The collector config must define a `resourcedetection` processor with `detectors: [gcp]`, `timeout: 5s`, and `override: false`.
- The collector must define a `metrics` pipeline with receivers `[otlp]`, processors `[resourcedetection, resource, batch]`, and exporters `[googlecloud]`.
- The `traces` pipeline must remain `[otlp] -> [resource, batch] -> [googlecloud]`.
- The `googlecloud` exporter must write metrics with the default `workload.googleapis.com/` prefix using the same ADC credentials as traces, with no explicit credentials in the config.
- `k8s/otel-collector-configmap.yaml` and the root `otel-collector-config.yaml` must contain identical collector configurations.

### Requirement 8.7: Deployment Resource Attributes for Metrics

**User Story**: As a platform engineer, I want the todo-api container to supply pod-level resource attributes, so that Cloud Monitoring maps the metric to the `k8s_container` monitored resource.

**Acceptance Criteria**:
- The todo-api container in `k8s/deployment.yaml` must set `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup`.
- The container must set `K8S_POD_NAME` from `metadata.name` and `K8S_NAMESPACE_NAME` from `metadata.namespace` via the downward API.
- The container must set `OTEL_RESOURCE_ATTRIBUTES=k8s.pod.name=$(K8S_POD_NAME),k8s.namespace.name=$(K8S_NAMESPACE_NAME),k8s.container.name=todo-api`.
- `OTEL_EXPORTER_OTLP_ENDPOINT` must remain `http://localhost:4317`, shared by traces and metrics.
- In Cloud Monitoring, the metric must appear on the `k8s_container` resource with `project_id=gcp-poc-app-dev`, `cluster_name=example-private-cluster`, `namespace_name=todo-app`, and `container_name=todo-api`.

### Requirement 8.8: Cloud Monitoring IAM

**User Story**: As a platform engineer, I want the node service account to have permission to write metrics, so that the collector can create time series in Cloud Monitoring without key files.

**Acceptance Criteria**:
- The node service account `dev-gke@gcp-poc-app-dev.iam.gserviceaccount.com` must be granted `roles/monitoring.metricWriter` on project `gcp-poc-app-dev`, and no broader monitoring role.
- The `gcloud projects add-iam-policy-binding` command for this binding must be documented in `k8s/README.md`.
- Authentication must use the node SA through ADC, with no key files and no Workload Identity.
- If the binding is missing, the collector must log `PermissionDenied`, and the traces pipeline and the application must continue to work.

### Requirement 8.9: Viewing p95/p99 Latency

**User Story**: As a developer, I want to view p95 and p99 latency per route in Cloud Monitoring, so that I can find slow endpoints.

**Acceptance Criteria**:
- The metric must be available in Cloud Monitoring as `workload.googleapis.com/http.server.request.duration`, kind `CUMULATIVE`, value type `DISTRIBUTION`, unit `s`.
- The metric labels must be `http_request_method`, `http_route`, `http_response_status_code`, `url_scheme`, and `network_protocol_version`.
- In Metrics Explorer, the 95th and 99th percentile aligners (1-minute alignment period) grouped by `http_route` must return latency values in seconds, and only `/todos` and `/todos/:id` must appear as `http_route` values.
- The stored bucket bounds (`explicitBuckets.bounds`) must equal the configured boundaries.
- `k8s/README.md` must document the Metrics Explorer steps (resource **Kubernetes Container**, metric name, percentile aligner and reducer, group by `http_route`) and an example PromQL query.

### Requirement 8.10: Metrics Dependencies

**User Story**: As a developer, I want the metrics packages declared with versions compatible with the existing SDK, so that the MeterProvider and resource objects interoperate.

**Acceptance Criteria**:
- `package.json` must declare `@opentelemetry/sdk-metrics` `^2.0.0`.
- `package.json` must declare `@opentelemetry/exporter-metrics-otlp-grpc` `^0.200.0`.
- `package.json` must declare `@opentelemetry/resources` `^2.0.0`, replacing `^1.30.0`.
