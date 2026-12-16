# Design Document: Todo OpenTelemetry GCP Cloud Tracing PoC

## Overview

This is a proof of concept (PoC) project that builds a simple Todo web application to demonstrate end-to-end distributed tracing with OpenTelemetry and GCP Cloud Trace. The application provides standard CRUD operations for todo items backed by a PostgreSQL database, structured JSON logging with Pino (correlated with trace IDs), and deploys on Google Kubernetes Engine (GKE) where traces are exported to GCP Cloud Trace via an OpenTelemetry Collector sidecar.

The PoC serves two purposes: (1) validate that OpenTelemetry auto-instrumentation correctly captures HTTP, Express route, and PostgreSQL database spans for a Node.js application, and (2) verify that those traces appear in GCP Cloud Trace with proper service attribution, enabling log-to-trace correlation through Pino's trace context injection.

The PoC also exports HTTP request latency metrics so that p95 and p99 latency per route can be viewed in GCP Cloud Monitoring. The existing `@opentelemetry/instrumentation-http` (already loaded by `getNodeAutoInstrumentations()`) records the stable-semconv histogram `http.server.request.duration` (seconds), so no manual instrumentation code is added. The SDK does not compute percentiles. It exports an explicit-bucket histogram over OTLP gRPC to the same collector sidecar, the collector's `googlecloud` exporter writes it to Cloud Monitoring as the distribution metric `workload.googleapis.com/http.server.request.duration` on the `k8s_container` resource, and Cloud Monitoring computes p95/p99 at query time with percentile aligners and reducers.

## Architecture

The system consists of three main components: the Todo API application (Node.js/Express), a Cloud SQL for PostgreSQL database (reached directly over its private IP via Private Service Access), and an OpenTelemetry Collector running as a sidecar in the same pod. The application exports traces via OTLP (gRPC) to the collector, which then forwards them to GCP Cloud Trace using the Google Cloud Trace exporter.

### High-Level System Architecture

```plantuml
@startuml
skinparam componentStyle rectangle

component "Client / Browser" as Client
component "GKE Ingress" as Ingress
component "Todo API\nNode.js/Express" as TodoAPI
database "Cloud SQL for PostgreSQL\n(private IP)" as Postgres
component "OpenTelemetry Collector\n(Sidecar)" as OTelCollector
cloud "GCP Cloud Trace" as CloudTrace
cloud "GCP Cloud Logging" as CloudLogging
component "stdout" as Stdout

Client -->|HTTP REST| Ingress
Ingress -->|HTTP| TodoAPI
TodoAPI -->|SQL over private IP :5432| Postgres
TodoAPI -->|OTLP gRPC| OTelCollector
OTelCollector -->|Cloud Trace API| CloudTrace
TodoAPI -->|Structured JSON| Stdout
Stdout -->|captured by GKE| CloudLogging
CloudLogging ..>|trace_id correlation| CloudTrace

note "GKE Pod" as pod
note bottom of pod
  TodoAPI and OTelCollector
  run in the same pod
end note

note right of CloudTrace
  GCP Services
end note
@enduml
```

### Request Flow and Trace Propagation

```plantuml
@startuml
actor Client
participant "Express App" as Express
participant "Route Handler" as Route
participant "PostgreSQL (pg)" as DB
participant "OTel Collector" as OTel
participant "GCP Cloud Trace" as Trace
participant "Pino Logger" as Log

Client -> Express: POST /todos (traceparent header)
note over Express
  OTel auto-instrumentation
  extracts W3C trace context
  creates server span
end note

Express -> Route: handler(req, res)
Route -> Log: log.info({ msg: "Creating todo" })
note over Log
  Pino instrumentation
  injects trace_id + span_id
  into log entry automatically
end note

Route -> DB: INSERT INTO todos ...
note over DB
  pg instrumentation
  creates DB span
  (db.system=postgresql)
end note

DB --> Route: inserted row
Route -> Log: log.info({ msg: "Todo created", id })
Route --> Express: res.status(201).json(todo)
Express --> Client: 201 Created

note over Express
  Span batch exported
  via OTLP gRPC to collector
end note
Express -> OTel: OTLP/trace export (batch)
OTel -> Trace: Cloud Trace API
note over Trace
  Trace visible in
  GCP Cloud Trace UI
end note
@enduml
```

### GKE Deployment Architecture

```plantuml
@startuml
node "GKE Cluster" {
  node "Namespace: todo-app" {
    node "Pod: todo-api-pod" {
      component "todo-api container\nNode.js + Express\nOTel SDK + OTLP exporter" as Container1
      component "otel-collector container\ngoogle-built collector\nCloud Trace exporter" as Container2
    }
    component "Service: todo-api-svc\nClusterIP :8080" as SVC1
  }
  component "GKE Ingress\nHTTP LoadBalancer" as Ingress
}

Ingress --> SVC1
SVC1 --> Container1
Container1 -->|OTLP gRPC localhost:4317| Container2
Container1 -->|SQL over private IP :5432| CloudSQL
Container2 -->|Cloud Trace API| CloudTrace

database "Cloud SQL for PostgreSQL" as CloudSQL

cloud "GCP Cloud Trace" as CloudTrace
@enduml
```

### HTTP Latency Metrics Pipeline

Metrics share the OTLP gRPC connection target (`localhost:4317`) and the node-SA ADC authentication model with traces. The traces pipeline in the collector is unchanged. A separate `metrics` pipeline is added.

```mermaid
graph LR
    subgraph Pod["GKE Pod: todo-api"]
        HTTP["instrumentation-http<br/>records http.server.request.duration (s)"]
        MP["MeterProvider<br/>View: explicit buckets<br/>View: drop legacy metrics"]
        PR["PeriodicExportingMetricReader<br/>interval 60s"]
        EXP["OTLPMetricExporter (gRPC)"]
        subgraph Col["otel-collector sidecar"]
            R["otlp receiver :4317"]
            RD["resourcedetection (gcp)"]
            RS["resource"]
            B["batch"]
            GC["googlecloud exporter"]
        end
        HTTP --> MP --> PR --> EXP -->|OTLP gRPC localhost:4317| R
        R --> RD --> RS --> B --> GC
    end
    GC -->|"Cloud Monitoring API<br/>(roles/monitoring.metricWriter)"| CM["Cloud Monitoring<br/>workload.googleapis.com/http.server.request.duration<br/>DISTRIBUTION on k8s_container"]
    CM --> ME["Metrics Explorer<br/>ALIGN_PERCENTILE_95 / _99<br/>group by http_route"]
```

```mermaid
sequenceDiagram
    participant C as Client
    participant H as instrumentation-http
    participant X as Express (instrumentation-express)
    participant M as MeterProvider (histogram)
    participant R as PeriodicExportingMetricReader
    participant O as otel-collector
    participant G as Cloud Monitoring

    C->>H: GET /todos/42
    H->>X: request (RPC metadata in context)
    X->>X: route matched, rpcMetadata.route = "/todos/:id"
    X-->>H: response finished (status 200)
    H->>M: record(duration_s, {http.request.method, http.route, http.response.status_code, url.scheme, network.protocol.version})
    Note over M: cumulative bucket counts updated in memory
    R->>M: collect() every 60s
    R->>O: OTLP ExportMetricsServiceRequest
    O->>O: resourcedetection(gcp) adds k8s/cloud attrs, batch
    O->>G: CreateTimeSeries (DISTRIBUTION)
    Note over G: p95/p99 computed at query time from bucket counts
```

**Design decisions**:
- **Histogram source**: `@opentelemetry/instrumentation-http@0.202.0` (installed through `auto-instrumentations-node@0.60.1`) creates `http.server.request.duration` (unit `s`) when stable HTTP semconv is opted in. `http.route` comes from the RPC metadata that `instrumentation-express` fills with the matched route template, so the value is `/todos/:id` and never `/todos/42`.
- **`OTEL_SEMCONV_STABILITY_OPT_IN=http/dup`** (not `http`): with `http`, instrumentation-http would also replace the old span attributes (`http.method`, `http.status_code`, `net.peer.*`) with the stable names. That would change existing traces and break Requirement 1.3. `http/dup` keeps the old span attributes and adds the stable ones. It also records both the legacy `http.server.duration` (ms) and the stable `http.server.request.duration` (s) histograms, so a Drop View removes the legacy server and client duration metrics. Only the stable server histogram reaches Cloud Monitoring.
- **Explicit buckets, not exponential**: the View overrides the instrument's advisory boundaries with finer ones between 100 ms and 500 ms. Exponential histograms are out of scope because their conversion by the `googlecloud` exporter has not been verified for this setup.
- **60 s export interval**: Cloud Monitoring rejects writes to a single time series more often than once every 5 s (and recommends far less often for custom metrics). With 60 s, each series is written once per minute, which matches the default 1-minute alignment period in Metrics Explorer.
- **Percentile accuracy**: p95/p99 are interpolated within a bucket, so their error is bounded by the width of the bucket that holds the percentile (for example 50 ms in the 0.1-0.15 s bucket). The boundaries are dense where this API's latencies are expected to fall.
- **Other auto-instrumentation metrics**: with a MeterProvider registered, `instrumentation-pg` (`db.client.operation.duration`, `db.client.connection.*`), `instrumentation-undici`, and `instrumentation-runtime-node` (event loop, GC, heap) also start recording. They are outside the scope of this change, so Drop Views keep them out of Cloud Monitoring (fewer billable series). Enabling them later only requires removing a Drop View.

## Components and Interfaces

### Component 1: Todo API Application

**Purpose**: Serves the REST API for todo CRUD operations. Initializes OpenTelemetry SDK before application code loads, uses auto-instrumentation for Express, HTTP, and pg (PostgreSQL) libraries, and uses Pino for structured logging with trace context injection.

**Interface**:
```javascript
// Express application entry point
/**
 * @typedef {Object} TodoApp
 * @property {import('express').Application} app - Express application instance
 * @property {function(number): Promise<void>} start - Start the server on the given port
 * @property {function(): Promise<void>} stop - Gracefully stop the server
 */

// REST API surface (Express routes)
/**
 * @typedef {Object} TodoRoutes
 * Route handlers are async functions (req, res) => Promise<void>
 */

// POST /todos - create a new todo
// GET /todos - list all todos
// GET /todos/:id - get a single todo by ID
// PUT /todos/:id - update a todo
// DELETE /todos/:id - delete a todo
```

**Responsibilities**:
- Load OpenTelemetry SDK and register auto-instrumentations before any other module imports
- Serve Express REST endpoints for todo CRUD operations
- Execute parameterized SQL queries against PostgreSQL
- Emit structured JSON logs via Pino with automatic trace context correlation
- Export traces via OTLP gRPC to the sidecar collector

### Component 2: OpenTelemetry SDK Initialization (Tracing Setup)

**Purpose**: Configures and starts the OpenTelemetry SDK. This module MUST be imported before any application code so that auto-instrumentation can patch libraries before they are loaded.

**Interface**:
```javascript
// tracing.js - imported via --require flag before app starts
/**
 * @typedef {Object} TracingConfig
 * @property {string} serviceName           - e.g. "todo-api"
 * @property {string} otlpEndpoint           - e.g. "http://localhost:4317" (sidecar)
 * @property {Object<string, string>} resourceAttributes - service.name, service.version, deployment.environment
 */

/**
 * @typedef {Object} TracingSetup
 * @property {function(TracingConfig): void} initializeTracing
 * Registers:
 * - NodeSDK with BatchSpanProcessor (OTLP gRPC exporter)
 * - @opentelemetry/auto-instrumentations-node (Express, HTTP, pg, Pino, etc.)
 * - Resource with service.name and service.version attributes
 * - PeriodicExportingMetricReader (OTLP gRPC metric exporter, 60 s interval)
 * - Metric Views (explicit buckets for http.server.request.duration, Drop for out-of-scope metrics)
 */

/**
 * Metrics configuration exported from tracing.js so tests can assert it
 * without starting the SDK.
 * @typedef {Object} MetricsConfig
 * @property {number}   METRIC_EXPORT_INTERVAL_MS     - 60000
 * @property {number[]} HTTP_SERVER_DURATION_BUCKETS  - boundaries in seconds, strictly increasing
 * @property {function(): import('@opentelemetry/sdk-metrics').ViewOptions[]} buildMetricViews
 * @property {function(string): import('@opentelemetry/sdk-metrics').IMetricReader} createMetricReader
 *           - argument is the OTLP endpoint (same value as the trace exporter)
 */
```

**Responsibilities**:
- Initialize NodeSDK with OTLP trace exporter pointing to the sidecar collector
- Register `getNodeAutoInstrumentations()` to auto-instrument Express, HTTP, pg, and Pino
- Configure batch span processor for efficient trace export (batch size, export interval)
- Set resource attributes for service identification in Cloud Trace
- Build the resource with `resourceFromAttributes()` from `@opentelemetry/resources` 2.x. The current `new Resource()` comes from `@opentelemetry/resources@1.30.1`, while `sdk-node@0.200`, `sdk-trace-base@2.0` and `sdk-metrics@2.0` all depend on `resources@2.0.0`. The 1.x class lacks the 2.x interface that NodeSDK merges with detected resources and that the MeterProvider reads, so the fix also applies to traces
- Register a `PeriodicExportingMetricReader` with `OTLPMetricExporter` (`@opentelemetry/exporter-metrics-otlp-grpc`) to the same `OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://localhost:4317`), `exportIntervalMillis: 60000`, cumulative temporality (the exporter default, which the `googlecloud` exporter expects for distributions)
- Register Views: an explicit-bucket histogram View on `http.server.request.duration`, and Drop Views for `http.server.duration`, `http.client.*`, `db.client.*`, and `nodejs.*`/`v8js.*` (runtime metrics)
- No manual metric instruments. `instrumentation-http` records the histogram

### Component 3: PostgreSQL Data Layer

**Purpose**: Manages database connections and executes parameterized queries for todo operations. The `pg` library is auto-instrumented by OpenTelemetry to create database spans automatically.

**Interface**:
```javascript
// db.js - PostgreSQL connection pool and query helpers
/**
 * @typedef {Object} DatabaseConfig
 * @property {string} host
 * @property {number} port
 * @property {string} database
 * @property {string} user
 * @property {string} password
 * @property {number} maxConnections  - pool size
 */

/**
 * @typedef {Object} TodoRepository
 * @property {function(CreateTodoInput): Promise<Todo>} create
 * @property {function(): Promise<Todo[]>} findAll
 * @property {function(number): Promise<Todo|null>} findById
 * @property {function(number, UpdateTodoInput): Promise<Todo|null>} update
 * @property {function(number): Promise<boolean>} delete
 */

// Database spans auto-created by pg instrumentation:
// span name: "INSERT todos" / "SELECT todos" etc.
// attributes: db.system=postgresql, db.statement, net.peer.name, net.peer.port
```

**Responsibilities**:
- Maintain a connection pool to PostgreSQL
- Execute parameterized SQL queries (prevents SQL injection)
- Return typed results to the route handlers
- Database spans are automatically created by the `pg` auto-instrumentation

### Component 4: Pino Logger with Trace Correlation

**Purpose**: Provides high-performance structured JSON logging with automatic trace context injection. The `@opentelemetry/instrumentation-pino` package (included in auto-instrumentations) automatically injects `trace_id` and `span_id` into every log entry when a span is active.

**Interface**:
```javascript
// logger.js - Pino logger factory
/**
 * @typedef {Object} LoggerConfig
 * @property {string} level          - "info" in production, "debug" in dev
 * @property {boolean} prettyPrint   - true for dev, false for GKE (JSON to stdout)
 */

// Pino logger with trace context injection enabled via OTel instrumentation
// Configured with GCP Cloud Logging compatibility:
//   - level → mapped to "severity" (string: "INFO", "WARNING", "ERROR", etc.)
//   - time → mapped to "timestamp" (ISO 8601 string, not epoch ms)
// Achieved via pino config: { level: 'info', timestamp: pino.stdTimeFunctions.isoTime,
//   formatters: { level(label) { return { severity: label.toUpperCase() } } } }
// Every log entry automatically includes:
// { severity: "INFO", timestamp: "2024-01-15T12:00:00.000Z",
//   trace_id: "abc123...", span_id: "def456...", trace_flags: "01", msg: "..." }
```

**Responsibilities**:
- Output structured JSON logs to stdout (captured by GKE and sent to Cloud Logging)
- Use GCP Cloud Logging compatible field names: `"severity"` (string, e.g. `"INFO"`) instead of Pino's default numeric `"level"`, and `"timestamp"` (ISO 8601 string) instead of epoch milliseconds `"time"`
- Automatically correlate logs with active traces via `trace_id` and `span_id` (injected by `@opentelemetry/instrumentation-pino`)
- Support configurable log levels
- The `@opentelemetry/instrumentation-pino` auto-instrumentation handles trace context injection — no manual code needed in the application

### Component 5: OpenTelemetry Collector (Sidecar)

**Purpose**: Receives OTLP trace data from the application and exports it to GCP Cloud Trace. Runs as a sidecar container in the same pod as the Todo API, authenticating via Application Default Credentials from the GKE node pool's service account (`roles/cloudtrace.agent`).

**Collector Configuration**:
```yaml
# otel-collector-config.yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317

processors:
  batch:
    send_batch_size: 512
    timeout: 5s
  # Resource processor to add GCP-specific attributes
  resource:
    attributes:
      - key: cloud.platform
        value: gcp_kubernetes_engine
        action: upsert

exporters:
  googlecloud:
    # Credentials come from Application Default Credentials via the GKE node's
    # service account (roles/cloudtrace.agent). No explicit credentials needed.

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [resource, batch]
      exporters: [googlecloud]
```

**Responsibilities**:
- Accept OTLP gRPC trace exports from the application on localhost:4317
- Batch spans for efficient export to Cloud Trace API
- Authenticate using the GKE node pool's service account via ADC (no manual credential files)
- Add GCP-specific resource attributes for trace attribution
- Accept OTLP gRPC metric exports on the same receiver and write them to Cloud Monitoring

**Metrics additions** (applied identically to `k8s/otel-collector-configmap.yaml` and the root `otel-collector-config.yaml`; the `traces` pipeline is not changed):

```yaml
processors:
  # New. Adds cloud.provider, cloud.platform, cloud.region / cloud.availability_zone,
  # k8s.cluster.name and host.id from the GKE metadata server. The googlecloud
  # exporter needs location and cluster name to map metrics to k8s_container.
  resourcedetection:
    detectors: [gcp]
    timeout: 5s
    override: false
  # batch and resource: unchanged (shared with the traces pipeline)

exporters:
  googlecloud:
    # Unchanged. With no metric config, metrics are written with the default
    # prefix workload.googleapis.com/ and the same ADC (node SA) credentials.

service:
  pipelines:
    traces:                      # unchanged
      receivers: [otlp]
      processors: [resource, batch]
      exporters: [googlecloud]
    metrics:                     # new
      receivers: [otlp]
      processors: [resourcedetection, resource, batch]
      exporters: [googlecloud]
```

**Monitored resource mapping**: the `googlecloud` exporter (contrib 0.120.0) maps a metric to `k8s_container` only when the resource carries `cloud.availability_zone` or `cloud.region`, `k8s.cluster.name`, `k8s.namespace.name`, `k8s.pod.name`, and `k8s.container.name`. If pod or container attributes are missing, it falls back to `k8s_pod`, `k8s_node` or `k8s_cluster`. The `gcp` detector supplies location and cluster name only. The pod-level attributes come from the application through `OTEL_RESOURCE_ATTRIBUTES` (see Deployment Changes below). NodeSDK's default `envDetector` merges them into the resource.

**Resulting metric in Cloud Monitoring**:

| Field | Value |
|-------|-------|
| Metric type | `workload.googleapis.com/http.server.request.duration` |
| Kind / value type | `CUMULATIVE` / `DISTRIBUTION` |
| Unit | `s` |
| Monitored resource | `k8s_container` (`project_id=gcp-poc-app-dev`, `location`, `cluster_name=example-private-cluster`, `namespace_name=todo-app`, `pod_name`, `container_name=todo-api`) |
| Metric labels | `http_request_method`, `http_route`, `http_response_status_code`, `url_scheme`, `network_protocol_version` (the exporter replaces `.` with `_`) |

### Component 6: Deployment and IAM Changes for Metrics

**Purpose**: Configures the todo-api container and the node pool identity so that metrics are produced with the right attributes and can be written to Cloud Monitoring.

**todo-api container env additions** (`k8s/deployment.yaml`):

```yaml
- name: OTEL_SEMCONV_STABILITY_OPT_IN
  value: http/dup          # stable http.server.request.duration + unchanged span attributes
- name: K8S_POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: K8S_NAMESPACE_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: OTEL_RESOURCE_ATTRIBUTES
  value: k8s.pod.name=$(K8S_POD_NAME),k8s.namespace.name=$(K8S_NAMESPACE_NAME),k8s.container.name=todo-api
```

`OTEL_EXPORTER_OTLP_ENDPOINT` stays `http://localhost:4317` and is shared by traces and metrics. The collector container is unchanged apart from its ConfigMap.

**IAM** (documented in `k8s/README.md`, one-time setup):

```bash
gcloud projects add-iam-policy-binding gcp-poc-app-dev \
  --member="serviceAccount:dev-gke@gcp-poc-app-dev.iam.gserviceaccount.com" \
  --role="roles/monitoring.metricWriter"
```

The node pool already has the `cloud-platform` access scope, which covers `monitoring.write`, so no node pool recreation is needed. Authentication is the same node-SA ADC model as traces, with no key files and no Workload Identity.

**Viewing p95/p99** (documented in `k8s/README.md`):
1. Cloud Console, Monitoring, Metrics Explorer.
2. Select resource **Kubernetes Container**, metric `workload.googleapis.com/http.server.request.duration`.
3. Aggregation: aligner **95th percentile** (or **99th percentile**), alignment period 1 min. Group by `http_route` (optionally `http_request_method`), with reducer **95th/99th percentile** when combining pods.
4. Equivalent MQL/PromQL can be used for dashboards, for example PromQL `histogram_quantile(0.95, sum by (http_route, le) (rate(workload_googleapis_com:http_server_request_duration_bucket{monitored_resource="k8s_container"}[5m])))`.

**Responsibilities**:
- Opt the HTTP instrumentation into stable semconv without changing span attributes
- Supply pod-level resource attributes so metrics map to `k8s_container`
- Give the node SA permission to write time series

## Data Models

### Model 1: Todo

```javascript
/**
 * @typedef {Object} Todo
 * @property {number} id
 * @property {string} title
 * @property {string|null} description
 * @property {boolean} completed
 * @property {string} created_at  - ISO 8601 timestamp
 * @property {string} updated_at  - ISO 8601 timestamp
 */
```

**Validation Rules**:
- `id`: auto-generated by PostgreSQL (SERIAL PRIMARY KEY)
- `title`: required, non-empty string, max 255 characters
- `description`: optional, nullable, max 1000 characters
- `completed`: boolean, defaults to `false`
- `created_at`: auto-generated by PostgreSQL (DEFAULT NOW())
- `updated_at`: auto-updated by PostgreSQL trigger or application

### Model 2: CreateTodoInput

```javascript
/**
 * @typedef {Object} CreateTodoInput
 * @property {string} title
 * @property {string|null} [description]  - optional
 */
```

**Validation Rules**:
- `title`: required, non-empty string, 1-255 characters
- `description`: optional, nullable, max 1000 characters

### Model 3: UpdateTodoInput

```javascript
/**
 * @typedef {Object} UpdateTodoInput
 * @property {string} [title]          - optional
 * @property {string|null} [description]  - optional
 * @property {boolean} [completed]    - optional
 */
```

**Validation Rules**:
- At least one field must be provided
- `title`: if provided, non-empty string, 1-255 characters
- `description`: if provided, nullable, max 1000 characters
- `completed`: if provided, boolean

### Model 4: API Error Response

```javascript
/**
 * @typedef {Object} ErrorResponse
 * @property {Object} error
 * @property {string} error.code     - e.g. "NOT_FOUND", "VALIDATION_ERROR", "INTERNAL_ERROR"
 * @property {string} error.message
 */
// Note: trace_id is NOT manually added here — Pino instrumentation
// adds it to the log entry automatically, and the response
// includes the trace_id in headers (x-cloud-trace-context is GCP-native,
// but OTel propagation uses W3C traceparent)
```

### Model 5: HTTP Server Request Duration Metric

```javascript
/**
 * Stream produced by instrumentation-http and shaped by the View in tracing.js.
 * @typedef {Object} HttpServerDurationPoint
 * @property {'http.server.request.duration'} name
 * @property {'s'} unit
 * @property {Object} attributes
 * @property {string} attributes['http.request.method']        - GET|POST|PUT|DELETE|... or "_OTHER"
 * @property {string} [attributes['http.route']]               - route template, e.g. "/todos/:id"; absent when no route matched
 * @property {number} attributes['http.response.status_code']  - e.g. 200, 201, 204, 400, 404, 500
 * @property {string} attributes['url.scheme']                 - "http"
 * @property {string} [attributes['network.protocol.version']] - e.g. "1.1"
 * @property {Object} value
 * @property {number} value.count
 * @property {number} value.sum                                - seconds
 * @property {number} [value.min]
 * @property {number} [value.max]
 * @property {{ boundaries: number[], counts: number[] }} value.buckets
 *           - counts.length === boundaries.length + 1 (last bucket is +Inf)
 */

const HTTP_SERVER_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75, 1, 2.5, 5, 10,
];
```

**Validation Rules**:
- `boundaries` are strictly increasing, positive, and in seconds
- Bucket `i` counts values `v` with `boundaries[i-1] < v <= boundaries[i]`. Bucket 0 is `(-Inf, boundaries[0]]` and the last bucket is `(boundaries[n-1], +Inf)`
- `http.route` is a route template from Express (`/todos` or `/todos/:id`). It never contains a concrete ID, query string or raw URL
- No high-cardinality attributes: no `url.full`, `url.path`, `url.query`, `client.address`, `user_agent.original`, or todo IDs. instrumentation-http's stable metric attribute set does not include them, and the View does not add any
- Cardinality bound for this API: 5 routes x observed status codes (6 or fewer per route) x 1 scheme x 1 protocol version, plus unmatched-route series. This is roughly 30 series per pod, well under the SDK default cardinality limit of 2000 streams per instrument

### Database Schema

```sql
CREATE TABLE IF NOT EXISTS todos (
  id SERIAL PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_todos_completed ON todos(completed);
```

## Key Functions with Formal Specifications

### Function 1: initializeTracing()

```javascript
// tracing.js
/**
 * Initializes the OpenTelemetry SDK.
 * @param {TracingConfig} config - Tracing configuration
 * @returns {void}
 */
function initializeTracing(config) { /* ... */ }
```

**Preconditions:**
- `config.serviceName` is a non-empty string
- `config.otlpEndpoint` is a valid URI (e.g., `http://localhost:4317`)
- This function is called before any other module that uses instrumented libraries is imported (achieved via `--require ./tracing.js`)

**Postconditions:**
- A global `TracerProvider` is registered
- `BatchSpanProcessor` is configured with OTLP gRPC exporter pointing to `config.otlpEndpoint`
- `getNodeAutoInstrumentations()` is registered, enabling automatic spans for Express, HTTP, pg, and Pino
- Resource attributes include `service.name`, `service.version`, and `deployment.environment`
- All subsequently loaded instrumented libraries produce spans automatically

**Loop Invariants:** N/A (no loops)

### Function 2: createTodo()

```javascript
// routes/todos.js
/**
 * POST /todos - create a new todo
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function createTodo(req, res) { /* ... */ }
```

**Preconditions:**
- `req.body` exists and contains `title` (string, non-empty, 1-255 chars)
- `req.body.description` if present is a string or null, max 1000 chars
- Database connection pool is initialized and healthy
- An active span exists (auto-created by Express instrumentation for this route)

**Postconditions:**
- On success: `res.status(201)` is called with a JSON body matching `Todo`, including the newly assigned `id`
- On validation failure: `res.status(400)` is called with an `ErrorResponse` body
- On database error: `res.status(500)` is called with an `ErrorResponse` body
- No partial database writes occur on error (parameterized query is atomic)
- The active span has attributes: `http.method=POST`, `http.route=/todos`, `http.status_code=201|400|500`

**Loop Invariants:** N/A (no loops)

### Function 3: listTodos()

```javascript
// routes/todos.js
/**
 * GET /todos - list all todos
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function listTodos(req, res) { /* ... */ }
```

**Preconditions:**
- Database connection pool is initialized and healthy
- An active span exists (auto-created by Express instrumentation)

**Postconditions:**
- On success: `res.status(200)` is called with a JSON array of `Todo` objects
- On database error: `res.status(500)` is called with an `ErrorResponse` body
- The database span (auto-created by pg instrumentation) has attributes: `db.system=postgresql`, `db.statement=SELECT * FROM todos ORDER BY created_at DESC`

**Loop Invariants:** N/A (no loops)

### Function 4: getTodo()

```javascript
// routes/todos.js
/**
 * GET /todos/:id - get a single todo by ID
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function getTodo(req, res) { /* ... */ }
```

**Preconditions:**
- `req.params.id` exists and is parseable as a positive integer
- Database connection pool is initialized and healthy
- An active span exists

**Postconditions:**
- On success (todo found): `res.status(200)` with `Todo` JSON body
- On not found: `res.status(404)` with `ErrorResponse` body (code: "NOT_FOUND")
- On invalid ID format: `res.status(400)` with `ErrorResponse` body (code: "VALIDATION_ERROR")
- The database span has attributes: `db.system=postgresql`, `db.statement=SELECT * FROM todos WHERE id = $1`

**Loop Invariants:** N/A (no loops)

### Function 5: updateTodo()

```javascript
// routes/todos.js
/**
 * PUT /todos/:id - update a todo
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function updateTodo(req, res) { /* ... */ }
```

**Preconditions:**
- `req.params.id` exists and is parseable as a positive integer
- `req.body` contains at least one of: `title`, `description`, `completed`
- If `title` is provided, it is a non-empty string, 1-255 chars
- Database connection pool is initialized and healthy
- An active span exists

**Postconditions:**
- On success: `res.status(200)` with updated `Todo` JSON body, `updated_at` reflects current time
- On not found: `res.status(404)` with `ErrorResponse` body
- On validation failure: `res.status(400)` with `ErrorResponse` body
- The update is atomic (single SQL UPDATE statement with RETURNING clause)

**Loop Invariants:** N/A (no loops)

### Function 6: deleteTodo()

```javascript
// routes/todos.js
/**
 * DELETE /todos/:id - delete a todo
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function deleteTodo(req, res) { /* ... */ }
```

**Preconditions:**
- `req.params.id` exists and is parseable as a positive integer
- Database connection pool is initialized and healthy
- An active span exists

**Postconditions:**
- On success: `res.status(204)` with no response body
- On not found: `res.status(404)` with `ErrorResponse` body
- On invalid ID format: `res.status(400)` with `ErrorResponse` body

**Loop Invariants:** N/A (no loops)

### Function 7: validateTodoInput()

```javascript
// validation.js
/**
 * Validates the request body for creating a todo.
 * @param {unknown} body - The request body to validate
 * @returns {{ valid: boolean, errors: string[], data?: CreateTodoInput }}
 */
function validateCreateTodoInput(body) { /* ... */ }

/**
 * Validates the request body for updating a todo.
 * @param {unknown} body - The request body to validate
 * @returns {{ valid: boolean, errors: string[], data?: UpdateTodoInput }}
 */
function validateUpdateTodoInput(body) { /* ... */ }
```

**Preconditions:**
- `body` is defined (not null/undefined)

**Postconditions:**
- Returns an object with `valid` (boolean), `errors` (string[]), and optional `data`
- `valid === true` if and only if all validation rules pass
- `errors` array is empty when `valid === true`, non-empty when `valid === false`
- `data` is populated with the validated input when `valid === true`
- No mutations to the input `body` parameter

**Loop Invariants:**
- For field validation loops: all previously validated fields remain valid when the loop continues

### Function 8: createPool()

```javascript
// db.js
/**
 * Creates a PostgreSQL connection pool.
 * @param {DatabaseConfig} config - Database connection configuration
 * @returns {import('pg').Pool}
 */
function createPool(config) { /* ... */ }
```

**Preconditions:**
- `config.host` is a non-empty string
- `config.port` is a valid port number (1-65535)
- `config.database`, `config.user`, `config.password` are non-empty strings
- `config.maxConnections` is a positive integer (recommended: 10 for PoC)

**Postconditions:**
- Returns a `pg.Pool` instance with the specified configuration
- The pool is ready to accept connections
- Connection lifecycle is managed by the pool (connections created on demand, reused)

**Loop Invariants:** N/A (no loops)

### Function 9: buildMetricViews()

```javascript
// tracing.js
const { AggregationType } = require('@opentelemetry/sdk-metrics');

const HTTP_SERVER_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75, 1, 2.5, 5, 10,
];

// Instruments recorded by auto-instrumentations that are out of scope.
const DROPPED_INSTRUMENTS = [
  'http.server.duration',   // legacy ms histogram emitted under http/dup
  'http.client.*',          // legacy + stable client histograms
  'db.client.*',            // instrumentation-pg
  'nodejs.*',               // instrumentation-runtime-node
  'v8js.*',                 // instrumentation-runtime-node
];

/** @returns {import('@opentelemetry/sdk-metrics').ViewOptions[]} */
function buildMetricViews() {
  return [
    {
      instrumentName: 'http.server.request.duration',
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: HTTP_SERVER_DURATION_BUCKETS, recordMinMax: true },
      },
    },
    ...DROPPED_INSTRUMENTS.map((instrumentName) => ({
      instrumentName,
      aggregation: { type: AggregationType.DROP },
    })),
  ];
}
```

**Preconditions:**
- `HTTP_SERVER_DURATION_BUCKETS` is non-empty, strictly increasing, all values > 0

**Postconditions:**
- Exactly one View matches `http.server.request.duration`, and its aggregation is `EXPLICIT_BUCKET_HISTOGRAM` with `boundaries === HTTP_SERVER_DURATION_BUCKETS`
- No Drop View pattern matches `http.server.request.duration`
- No View sets `attributesProcessors`, so the attribute set from instrumentation-http is passed through unchanged
- Pure function with no side effects. Each call returns a new array

**Loop Invariants:** N/A (`map` over a constant list)

### Function 10: createMetricReader()

```javascript
// tracing.js
const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-grpc');

const METRIC_EXPORT_INTERVAL_MS = 60000;

/**
 * @param {string} url - OTLP gRPC endpoint (same as the trace exporter)
 * @returns {import('@opentelemetry/sdk-metrics').PeriodicExportingMetricReader}
 */
function createMetricReader(url) {
  return new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url }),
    exportIntervalMillis: METRIC_EXPORT_INTERVAL_MS,
    exportTimeoutMillis: 30000,
  });
}
```

**Preconditions:**
- `url` is a valid URI. The caller passes `process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317'`, the same expression used for `OTLPTraceExporter`
- `exportTimeoutMillis <= exportIntervalMillis` (required by `PeriodicExportingMetricReader`)

**Postconditions:**
- Returns a reader whose exporter targets `url` with cumulative temporality (exporter default)
- Collection and export run on a timer every 60 s and on `shutdown()` (final flush)
- Constructing the reader opens no connection. Connection failures surface only as export errors, which the SDK logs through `diag` and does not throw into application code

**Loop Invariants:** N/A

### Function 11: initializeTracing() (metrics additions)

```javascript
// tracing.js (changes only; trace configuration is unchanged)
const { resourceFromAttributes } = require('@opentelemetry/resources'); // ^2.0.0, replaces `Resource`

function initializeTracing() {
  try {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317';
    const sdk = new NodeSDK({
      resource: resourceFromAttributes({
        'service.name': 'todo-api',
        'service.version': '1.0.0',
        'deployment.environment': process.env.NODE_ENV || 'development',
      }),
      spanProcessors: [/* unchanged BatchSpanProcessor(OTLPTraceExporter({ url: endpoint })) */],
      metricReader: createMetricReader(endpoint),
      views: buildMetricViews(),
      instrumentations: [/* unchanged getNodeAutoInstrumentations(...) */],
    });
    sdk.start();
    process.once('SIGTERM', () => { sdk.shutdown().catch(() => {}); }); // flushes spans and metrics
    return sdk;
  } catch (err) {
    console.error('OpenTelemetry initialization failed:', err.message);
    return undefined;
  }
}

module.exports = {
  initializeTracing,
  buildMetricViews,
  createMetricReader,
  HTTP_SERVER_DURATION_BUCKETS,
  METRIC_EXPORT_INTERVAL_MS,
};
```

**Preconditions:**
- Same as Function 1
- `OTEL_SEMCONV_STABILITY_OPT_IN` contains `http/dup` (or `http`) in the process env before `tracing.js` is required. instrumentation-http reads it in its constructor

**Postconditions:**
- In addition to Function 1's postconditions, a global `MeterProvider` is registered with one `PeriodicExportingMetricReader` and the Views from `buildMetricViews()`
- Traces and metrics use the same resource object and the same OTLP endpoint
- If any metrics component throws during construction, the `catch` path runs, the app still starts, and the error is logged (failure isolation, same as traces)
- `sdk.shutdown()` on SIGTERM flushes pending metric points once before exit

**Loop Invariants:** N/A

## Algorithmic Pseudocode

### Main Application Startup Algorithm

```pascal
ALGORITHM startApplication(config)
INPUT: config of type AppConfig (port, dbConfig, tracingConfig)
OUTPUT: server of type http.Server

BEGIN
  // Step 1: Initialize OpenTelemetry BEFORE loading app modules
  // This is achieved via: node --require ./tracing.js ./app.js
  ASSERT tracingInitialized = true

  // Step 2: Initialize Pino logger
  logger ← createLogger({ level: config.logLevel, prettyPrint: config.isDev })
  logger.info({ msg: "Starting Todo API", version: config.version })

  // Step 3: Create database connection pool
  pool ← createPool(config.dbConfig)
  ASSERT pool != null

  // Step 4: Run database migrations
  success ← runMigrations(pool)
  IF NOT success THEN
    logger.error({ msg: "Database migration failed" })
    THROW DatabaseMigrationError
  END IF

  // Step 5: Create Express application with middleware
  app ← express()
  app.use(express.json())
  app.use(requestLogger(logger))   // Pino HTTP middleware

  // Step 6: Register routes
  registerTodoRoutes(app, pool, logger)

  // Step 7: Start HTTP server
  server ← app.listen(config.port)
  logger.info({ msg: "Todo API started", port: config.port })

  RETURN server
END
```

**Preconditions:**
- `config` is fully populated with valid values
- OpenTelemetry tracing is initialized (via --require flag)
- PostgreSQL database is reachable and accepting connections

**Postconditions:**
- HTTP server is listening on `config.port`
- Database migrations have been applied
- All Express routes are registered and instrumented

### Request Processing Algorithm (POST /todos)

```pascal
ALGORITHM handleCreateTodoRequest(req, res, pool, logger)
INPUT: req (HTTP request with body), res (HTTP response), pool (DB pool), logger (Pino)
OUTPUT: void (sends HTTP response)

BEGIN
  // Span auto-created by Express instrumentation: name="POST /todos"
  ASSERT activeSpan != null

  // Step 1: Parse and validate request body
  validationResult ← validateCreateTodoInput(req.body)
  IF NOT validationResult.valid THEN
    logger.warn({ msg: "Validation failed", errors: validationResult.errors })
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: validationResult.errors.join(", ") } })
    activeSpan.setAttribute("http.status_code", 400)
    RETURN
  END IF

  // Step 2: Create custom span for business logic
  tracer ← trace.getTracer("todo-api")
  WITH span ← tracer.startSpan("todo.create") DO
    span.setAttribute("todo.title", validationResult.data.title)

    // Step 3: Execute database query (pg auto-instrumentation creates child span)
    logger.info({ msg: "Creating todo", title: validationResult.data.title })
    todo ← pool.query(
      "INSERT INTO todos (title, description) VALUES ($1, $2) RETURNING *",
      [validationResult.data.title, validationResult.data.description]
    )

    // Step 4: Return created todo
    logger.info({ msg: "Todo created", id: todo.rows[0].id })
    span.setAttribute("todo.id", todo.rows[0].id)
    res.status(201).json(todo.rows[0])
    activeSpan.setAttribute("http.status_code", 201)
  END WITH

EXCEPT
  ON DatabaseError DO
    logger.error({ msg: "Database error", error: error.message })
    activeSpan.recordException(error)
    activeSpan.setAttribute("http.status_code", 500)
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Database error" } })

  ON OtherError DO
    logger.error({ msg: "Unexpected error", error: error.message })
    activeSpan.recordException(error)
    activeSpan.setAttribute("http.status_code", 500)
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } })
END
```

**Preconditions:**
- `req` is a valid Express Request with JSON body
- `res` is a valid Express Response
- `pool` is an initialized and healthy PostgreSQL connection pool
- `logger` is a Pino logger instance with trace context injection enabled
- An active span exists (created by Express auto-instrumentation)

**Postconditions:**
- Exactly one HTTP response is sent (`res.status()` called exactly once)
- On success: response status is 201, body is the created Todo object
- On validation error: response status is 400, body contains error details
- On database error: response status is 500, body contains generic error message
- The active span has `http.status_code` attribute set
- Database errors are recorded on the active span via `recordException()`

**Loop Invariants:** N/A (no loops)

### Trace Export Pipeline Algorithm

```pascal
ALGORITHM exportTraces(spans, otlpEndpoint)
INPUT: spans (array of Span objects), otlpEndpoint (URI string)
OUTPUT: void (asynchronous, fire-and-forget with retry)

BEGIN
  // Step 1: Batch spans for export
  FOR each span IN spans DO
    ASSERT span.endTime != null    // span must be ended before export
    batch.add(span)
  END FOR

  // Step 2: Export batch when size threshold or timeout reached
  IF batch.size >= BATCH_SIZE OR batch.age >= BATCH_TIMEOUT THEN
    TRY
      // OTLP gRPC export to sidecar collector
      otlpExporter.export(batch)
      batch.clear()
    EXCEPT
      ON ExportError DO
        // Retry with exponential backoff (handled by SDK)
        log.warn("Trace export failed, will retry", error)
        // SDK automatically retries with backoff
    END TRY
  END IF
END
```

**Preconditions:**
- All spans in the batch have been ended (have `endTime` set)
- `otlpEndpoint` is reachable (sidecar collector is running)

**Postconditions:**
- Span batches are exported to the OTLP endpoint when threshold is met
- Failed exports are retried by the SDK with exponential backoff
- No spans are lost during normal operation (batch processor buffers in memory)

**Loop Invariants:**
- All spans added to the batch have been ended before export
- Batch size only grows between exports; cleared after successful export

### HTTP Duration Recording Algorithm (instrumentation-http + View)

```pascal
ALGORITHM recordServerDuration(request, response, startTime)
INPUT: request, response (Node http objects), startTime (hrtime at request start)
OUTPUT: void (updates in-memory histogram state)

BEGIN
  // Runs once per server span, in _closeHttpSpan, guarded by _spanNotEnded
  // so a request that both finishes and errors is recorded only once.
  attrs ← {
    "http.request.method": normalizeMethod(request.method),   // unknown → "_OTHER"
    "url.scheme": "http",
    "network.protocol.version": request.httpVersion
  }
  IF response.statusCode IS SET THEN
    attrs["http.response.status_code"] ← response.statusCode
  END IF
  IF rpcMetadata.route IS DEFINED THEN                          // set by instrumentation-express
    attrs["http.route"] ← rpcMetadata.route                     // template, e.g. "/todos/:id"
  END IF

  durationMs ← hrTimeToMilliseconds(hrTimeDuration(startTime, hrTime()))
  durationS ← durationMs / 1000
  ASSERT durationS >= 0

  stream ← histogram.streamFor(attrs)                            // created on first use
  i ← smallest index such that durationS <= BOUNDARIES[i], ELSE length(BOUNDARIES)
  stream.counts[i] ← stream.counts[i] + 1
  stream.count ← stream.count + 1
  stream.sum ← stream.sum + durationS
  stream.min ← MIN(stream.min, durationS)
  stream.max ← MAX(stream.max, durationS)
END
```

**Preconditions:**
- A MeterProvider with the `http.server.request.duration` View is registered before instrumentation-http creates its instruments
- Stable semconv opted in (`http/dup`)

**Postconditions:**
- Exactly one stream's `count` increases, by exactly 1
- `sum(stream.counts) = stream.count` still holds
- No other stream is modified

**Loop Invariants:** N/A (bucket lookup is a search over a fixed sorted array; for all `j < i`, `durationS > BOUNDARIES[j]`)

### Periodic Metric Export Algorithm

```pascal
ALGORITHM exportMetricsPeriodically(reader, exporter)
INPUT: reader (PeriodicExportingMetricReader, interval 60s), exporter (OTLPMetricExporter)
OUTPUT: void (runs on a timer for the life of the process)

BEGIN
  EVERY 60 seconds OR ON shutdown DO
    snapshot ← reader.collect()          // cumulative points for all non-dropped streams
    IF snapshot is empty THEN
      CONTINUE
    END IF

    TRY
      WITH TIMEOUT 30 seconds DO
        exporter.export(snapshot)        // OTLP gRPC to localhost:4317
      END WITH
    EXCEPT
      ON ExportError OR Timeout DO
        diag.error("metric export failed")   // logged by SDK, never thrown to app
        // Cumulative temporality: the next successful export carries the
        // full totals, so a failed interval loses resolution, not counts.
    END TRY
  END EVERY
END
```

**Preconditions:**
- `exportTimeoutMillis (30000) <= exportIntervalMillis (60000)`

**Postconditions:**
- Each stream is exported at most once per interval (one point per series per 60 s, within Cloud Monitoring's per-series write limit)
- An export failure does not affect request handling and does not reset the cumulative state

**Loop Invariants:**
- For every stream, the exported `count` is non-decreasing across successive exports while the process lives (cumulative)
- `startTime` of a stream's points is constant across exports

### Collector Metrics Pipeline Algorithm

```pascal
ALGORITHM collectorMetricsPipeline(otlpRequest)
INPUT: otlpRequest (ExportMetricsServiceRequest from the app)
OUTPUT: void (CreateTimeSeries calls to Cloud Monitoring)

BEGIN
  resourceMetrics ← otlpReceiver.receive(otlpRequest)

  // resourcedetection: gcp detector results are cached after first detection
  FOR each rm IN resourceMetrics DO
    rm.resource ← merge(rm.resource, gcpDetected, override = false)
    // adds cloud.provider, cloud.platform, cloud.region / cloud.availability_zone,
    // k8s.cluster.name, host.id; keeps app-supplied k8s.pod/namespace/container
    rm.resource["cloud.platform"] ← "gcp_kubernetes_engine"   // resource processor (upsert)
  END FOR

  batches ← batch(resourceMetrics, send_batch_size = 512, timeout = 5s)

  FOR each batch IN batches DO
    FOR each point IN batch DO
      monitoredResource ← mapResource(point.resource)  // k8s_container when all labels present
      metricType ← "workload.googleapis.com/" + point.name
      labels ← replace(".", "_", point.attributes)
      timeSeries.add(metricType, monitoredResource, labels, toDistribution(point))
    END FOR
    TRY
      cloudMonitoring.createTimeSeries(timeSeries)    // ADC: node SA, roles/monitoring.metricWriter
    EXCEPT
      ON PermissionDenied OR Unavailable DO
        log.error(...)                                // collector retries per exporter defaults
    END TRY
  END FOR
END
```

**Preconditions:**
- Node SA has `roles/monitoring.metricWriter`; the node pool has the `cloud-platform` scope
- The app sends `k8s.pod.name`, `k8s.namespace.name`, `k8s.container.name` in its resource

**Postconditions:**
- Each histogram point becomes one `DISTRIBUTION` point whose `bucketOptions.explicitBuckets.bounds` equal the View's boundaries and whose `bucketCounts` equal the point's counts
- The traces pipeline is unaffected by metrics-pipeline failures (separate pipelines, shared receiver)

**Loop Invariants:**
- Points already converted in the current batch keep their mapped resource and labels

## Example Usage

### Starting the Application with Tracing

```javascript
// package.json scripts
// "start": "node --require ./tracing.js ./app.js"
// The --require flag ensures OTel SDK loads before app modules

// tracing.js - OpenTelemetry initialization
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-grpc');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { resourceFromAttributes } = require('@opentelemetry/resources');

function initializeTracing() {
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      'service.name': 'todo-api',
      'service.version': '1.0.0',
      'deployment.environment': process.env.NODE_ENV || 'development',
    }),
    traceExporter: new OTLPTraceExporter({
      url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317',
    }),
    instrumentations: [getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },  // disable noisy fs instrumentation
    })],
  });

  sdk.start();
}

module.exports = { initializeTracing };

// app.js - Express application
const express = require('express');
const pino = require('pino');
const { Pool } = require('pg');

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  // GCP Cloud Logging compatibility: ISO 8601 timestamp + string severity
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level(label) {
      return { severity: label.toUpperCase() };
    },
  },
});
const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'todos',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  max: 10,
});

const app = express();
app.use(express.json());

// POST /todos
app.post('/todos', async (req, res) => {
  const { title, description } = req.body;
  if (!title || title.length < 1 || title.length > 255) {
    logger.warn({ msg: 'Validation failed', field: 'title' });
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Title is required (1-255 chars)' }
    });
  }

  logger.info({ msg: 'Creating todo', title });
  const result = await pool.query(
    'INSERT INTO todos (title, description) VALUES ($1, $2) RETURNING *',
    [title, description || null]
  );

  logger.info({ msg: 'Todo created', id: result.rows[0].id });
  res.status(201).json(result.rows[0]);
});

// GET /todos
app.get('/todos', async (req, res) => {
  const result = await pool.query('SELECT * FROM todos ORDER BY created_at DESC');
  res.json(result.rows);
});

// GET /todos/:id
app.get('/todos/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id) || id < 1) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid ID format' }
    });
  }
  const result = await pool.query('SELECT * FROM todos WHERE id = $1', [id]);
  if (result.rows.length === 0) {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Todo with id ${id} not found` }
    });
  }
  res.json(result.rows[0]);
});

// PUT /todos/:id
app.put('/todos/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { title, description, completed } = req.body;
  const result = await pool.query(
    `UPDATE todos SET
       title = COALESCE($1, title),
       description = COALESCE($2, description),
       completed = COALESCE($3, completed),
       updated_at = NOW()
     WHERE id = $4 RETURNING *`,
    [title, description, completed, id]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Todo with id ${id} not found` }
    });
  }
  res.json(result.rows[0]);
});

// DELETE /todos/:id
app.delete('/todos/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const result = await pool.query('DELETE FROM todos WHERE id = $1', [id]);
  if (result.rowCount === 0) {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Todo with id ${id} not found` }
    });
  }
  res.status(204).send();
});

const PORT = parseInt(process.env.PORT || '8080');
app.listen(PORT, () => {
  logger.info({ msg: 'Todo API started', port: PORT });
});
```

### Example Log Output (with Trace Context)

The Pino logger must be configured for GCP Cloud Logging compatibility. By default, Pino outputs `"level"` as a numeric value (e.g., `30`) and `"time"` as epoch milliseconds. Cloud Logging expects `"severity"` as a string (e.g., `"INFO"`) and a `"timestamp"` in ISO 8601 format. The logger configuration maps Pino's fields to GCP's expected format:

```javascript
// logger.js - GCP Cloud Logging compatible Pino configuration
const pino = require('pino');

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  // Use ISO 8601 timestamp instead of epoch milliseconds
  timestamp: pino.stdTimeFunctions.isoTime,
  // Map numeric level to GCP severity string
  formatters: {
    level(label) {
      return { severity: label.toUpperCase() };
    },
  },
});

module.exports = logger;
```

Resulting log output (GCP Cloud Logging compatible):

```json
{
  "severity": "INFO",
  "timestamp": "2024-01-15T12:00:00.000Z",
  "pid": 1,
  "hostname": "todo-api-pod-abc123",
  "trace_id": "abcdef1234567890fedcba0987654321",
  "span_id": "1234567890abcdef",
  "trace_flags": "01",
  "msg": "Creating todo",
  "title": "Buy groceries"
}
```

> **Note**: The `"trace_id"` and `"span_id"` fields are automatically injected by `@opentelemetry/instrumentation-pino`. The `"severity"` (string, uppercase) and `"timestamp"` (ISO 8601) fields are required by GCP Cloud Logging to correctly parse log levels and timestamps. GCP Cloud Logging uses the `trace_id` field to link log entries to Cloud Trace spans.

### Example Trace in GCP Cloud Trace

When viewing a trace in Cloud Trace, the waterfall shows:
1. `POST /todos` (Express route span, ~2ms)
2. └─ `todo.create` (custom business logic span, ~1ms)
3.    └─ `INSERT todos` (pg database span, ~15ms, attributes: `db.system=postgresql`)

### Example: Exported Histogram Point

After `GET /todos/42` (200, 37 ms) and `GET /todos/7` (404, 12 ms), one collection yields two streams for the same route template:

```javascript
// InMemoryMetricExporter / OTLP payload (abridged)
{
  descriptor: { name: 'http.server.request.duration', unit: 's', type: 'HISTOGRAM' },
  dataPoints: [
    {
      attributes: {
        'http.request.method': 'GET', 'http.route': '/todos/:id',
        'http.response.status_code': 200, 'url.scheme': 'http', 'network.protocol.version': '1.1',
      },
      value: {
        count: 1, sum: 0.037, min: 0.037, max: 0.037,
        buckets: {
          boundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75, 1, 2.5, 5, 10],
          counts:     [0,     0,    0,     1,    0,     0,   0,    0,   0,   0,   0,    0, 0,   0, 0,  0],
        },
      },
    },
    { attributes: { /* ... */ 'http.route': '/todos/:id', 'http.response.status_code': 404 },
      value: { count: 1, sum: 0.012 /* counts[2] = 1 */ } },
  ],
}
```

### Example: Unit Test with In-Memory Metric Reader

```javascript
// test/http-metrics.test.js (sketch)
process.env.OTEL_SEMCONV_STABILITY_OPT_IN = 'http/dup'; // must be set before instrumentation-http is constructed
const { MeterProvider, PeriodicExportingMetricReader, InMemoryMetricExporter,
        AggregationTemporality } = require('@opentelemetry/sdk-metrics');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
process.env.OTEL_SDK_DISABLED = 'true';                 // require tracing.js for its exports only; sdk.start() is a no-op
const { buildMetricViews, HTTP_SERVER_DURATION_BUCKETS } = require('../tracing');

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
const meterProvider = new MeterProvider({ readers: [reader], views: buildMetricViews() });

const http = new HttpInstrumentation();
const express = new ExpressInstrumentation();
http.setMeterProvider(meterProvider);
http.enable(); express.enable();                 // before requiring app.js
const { app, pool } = require('../app');

it('records http.server.request.duration with route template and configured buckets', async () => {
  vi.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
  const server = app.listen(0);                  // real socket, so instrumentation-http sees it
  await fetchFrom(server, '/todos/42');          // expects 404
  await reader.forceFlush();
  const metric = findMetric(exporter.getMetrics(), 'http.server.request.duration');
  const point = metric.dataPoints.find((p) => p.attributes['http.route'] === '/todos/:id');
  expect(metric.descriptor.unit).toBe('s');
  expect(point.attributes['http.request.method']).toBe('GET');
  expect(point.attributes['http.response.status_code']).toBe(404);
  expect(point.value.count).toBe(1);
  expect(point.value.buckets.boundaries).toEqual(HTTP_SERVER_DURATION_BUCKETS);
  expect(findMetric(exporter.getMetrics(), 'http.server.duration')).toBeUndefined(); // dropped
  server.close();
});
```

instrumentation-http only patches `http` if it is enabled before `http` and `express` are first required in that module registry. vitest may already have loaded `http`, so if the in-process setup does not record anything, the test runs the request in a child process (`node -e`), like `test/tracing.test.js` does, and prints the collected points as JSON for the parent test to assert on. Either way, the test lives in its own file so the patched modules do not leak into other test files.

### Example: Config Test (fake modules, same pattern as `test/tracing-config.test.js`)

```javascript
// Extends the existing require.cache fakes with:
fake('@opentelemetry/exporter-metrics-otlp-grpc', {
  OTLPMetricExporter: class { constructor(cfg) { calls.metricExporter.push(cfg); } },
});
fake('@opentelemetry/sdk-metrics', {
  PeriodicExportingMetricReader: class { constructor(o) { calls.reader.push(o); } },
  AggregationType: { DROP: 1, EXPLICIT_BUCKET_HISTOGRAM: 4 },
});
fake('@opentelemetry/resources', {
  resourceFromAttributes: (attrs) => { calls.resource.push(attrs); return { attributes: attrs }; },
});

it('metric exporter uses the same endpoint as traces and a 60s interval', () => {
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4317';
  loadTracing();
  expect(calls.metricExporter).toEqual([{ url: 'http://collector:4317' }]);
  expect(calls.reader[0].exportIntervalMillis).toBe(60000);
  expect(calls.sdk[0].metricReader).toBeDefined();
  expect(calls.sdk[0].views.find((v) => v.instrumentName === 'http.server.request.duration')
    .aggregation.options.boundaries).toEqual(HTTP_SERVER_DURATION_BUCKETS);
});
```

The existing `Resource` fake in `test/tracing-config.test.js` is replaced by the `resourceFromAttributes` fake. The existing resource assertions (`calls.resource[0][...]`) keep working unchanged.

## Correctness Properties

### Property 1: Trace ID Correlation

**Statement**: For every HTTP request that results in at least one log entry, the log entry's `trace_id` field matches the `trace_id` of the span created for that HTTP request.

**Verification**: Make a request to `POST /todos`. In the application logs (stdout), find the log entry for "Creating todo". Extract the `trace_id` from that log entry. In GCP Cloud Trace, search for that `trace_id`. The trace must exist and contain the `POST /todos` server span.

**Validates: Requirements 1.1**

### Property 2: Span Hierarchy for Database Operations

**Statement**: Every database span created by the `pg` auto-instrumentation is a child span of the Express route handler span for the request that triggered the database operation.

**Verification**: Make a request to `GET /todos`. In Cloud Trace, the trace must show the `GET /todos` span as the parent and the `SELECT todos` span as its child. The parent-child relationship is established via the OTel context propagation.

**Validates: Requirements 1.2**

### Property 3: All CRUD Endpoints Produce Traces

**Statement**: Each of the five CRUD endpoints (POST, GET list, GET by ID, PUT, DELETE) produces at least one trace in Cloud Trace when called successfully.

**Verification**: Call each endpoint. Each call must produce a visible trace in Cloud Trace with the correct HTTP method and route attributes.

**Validates: Requirements 1.3**

### Property 4: Error Traces Include Exception Attributes

**Statement**: When a request results in a 500 error (e.g., database unavailable), the corresponding trace span includes exception information via `recordException()`.

**Verification**: Temporarily make the database unreachable. Send a request to `GET /todos`. The trace in Cloud Trace must show the span with an exception status and error attributes.

**Validates: Requirements 1.4**

### Property 5: Trace Context Propagation via W3C Traceparent

**Statement**: When a client sends a request with a `traceparent` header (W3C Trace Context format), the application's server span continues the same trace rather than starting a new one.

**Verification**: Generate a traceparent header with a known trace_id. Send a request with that header. The trace in Cloud Trace must use the same trace_id, and the server span must be a child of the propagated trace.

**Validates: Requirements 1.5**

### Property 6: No Traces Lost During Normal Operation

**Statement**: Under normal operation (collector available, no memory pressure), every span created by the application is exported to Cloud Trace within the batch export interval (default 5 seconds).

**Verification**: Send 10 requests. Count the spans in Cloud Trace. The count must equal or exceed the expected number (10 server spans + database spans + custom spans).

**Validates: Requirements 1.6**

### Property 7: One Histogram Observation per Completed Request

**Statement**: For every sequence of completed HTTP requests `R`, and for every attribute key `k = (http.request.method, http.route, http.response.status_code)`, the `count` of the `http.server.request.duration` stream for `k` increases between two collections by exactly the number of requests in `R` with key `k`. Streams for other keys are unchanged.

```javascript
// ∀ requests: Δcount(k) === requests.filter(r => key(r) === k).length
```

**Verification**: Property test (fast-check) generates sequences of `(method, path, mockedDbResult)` over the five routes (valid IDs, invalid IDs, found, not found, DB error). Run them against the instrumented app with an in-memory reader, collect, and compare per-key counts with the expected tally.

**Validates: Requirements 8.1**

### Property 8: Bucket Counts Sum to Total Count

**Statement**: For every exported `http.server.request.duration` data point, `sum(buckets.counts) === count`, and `buckets.counts.length === buckets.boundaries.length + 1`.

**Verification**: Asserted on every data point produced in Property 7's runs.

**Validates: Requirements 8.2**

### Property 9: Configured Bucket Boundaries

**Statement**: For every exported `http.server.request.duration` data point, `buckets.boundaries` deep-equals `HTTP_SERVER_DURATION_BUCKETS`, which is strictly increasing with all values > 0. The instrument's advisory boundaries (which lack 0.15, 0.2 and 0.3) are never used.

**Verification**: Unit test on `buildMetricViews()`, plus an assertion on exported points in the in-memory test. Manual check: the time series in Cloud Monitoring (`timeSeries.list`) shows `bucketOptions.explicitBuckets.bounds` equal to the same list.

**Validates: Requirements 8.2**

### Property 10: Non-Negative Durations

**Statement**: Every recorded duration is `>= 0`. For every data point, `sum >= 0`, `min >= 0`, and `min <= max` whenever `count > 0`.

**Verification**: Asserted on every data point in Property 7's runs.

**Validates: Requirements 8.1**

### Property 11: Duration Is Recorded in Seconds and Is Plausible

**Statement**: For a request whose handler is delayed by a known amount `d` seconds (for example a mocked `pool.query` that resolves after `d`), the recorded value `v` satisfies `v >= d` and falls in the bucket `(b[i-1], b[i]]` that contains `v`. The unit is `s`, not `ms`.

**Verification**: Example test with `d = 0.12` s: the observation lands in the `(0.1, 0.15]` bucket (index 6) or a later one, and `sum >= 0.12`.

**Validates: Requirements 8.1**

### Property 12: http.route Never Contains a Concrete ID

**Statement**: For every exported data point, if `http.route` is present then it is one of the registered route templates `{"/todos", "/todos/:id"}`. It never matches `/\d/`, never contains `?`, and never equals the raw request path. Requests that match no route omit `http.route`.

**Verification**: Property test generates arbitrary paths (`/todos/<random digits>`, `/todos/<random string>`, `/todos/1?x=y`, unknown paths). Every data point's `http.route` must be absent or in the template set.

**Validates: Requirements 8.3**

### Property 13: Bounded Attribute Set

**Statement**: For every exported data point, the attribute keys are a subset of `{http.request.method, http.route, http.response.status_code, url.scheme, network.protocol.version}`, and `http.request.method` is one of the known HTTP methods or `_OTHER`. No `url.*` path or query, client address, user agent, or todo field appears.

**Verification**: Asserted on every data point in Property 7's and Property 12's runs.

**Validates: Requirements 8.3**

### Property 14: Only In-Scope Metrics Are Exported

**Statement**: The set of metric names exported by the reader is a subset of `{http.server.request.duration}`. In particular `http.server.duration` (legacy, ms), `http.client.*`, `db.client.*`, `nodejs.*` and `v8js.*` are never exported.

**Verification**: In-memory test after requests that also hit the (mocked) pg path. Manual check: Metrics Explorer lists no other `workload.googleapis.com/` metrics from this workload.

**Validates: Requirements 8.2**

### Property 15: Span Attributes Unchanged by Semconv Opt-In

**Statement**: With `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup`, every HTTP server span still carries the attributes required by Requirement 1.3 (`http.method`, `http.route`, `http.status_code`). The stable names are added alongside them.

**Verification**: The existing tracing tests run with the env var set and continue to pass.

**Validates: Requirements 1.3, 8.1**

### Property 16: Metric Export Failure Isolation

**Statement**: When the metrics endpoint is unreachable, or the OTLP metric exporter or reader throws, every request returns the same status and body it would return with metrics working, and the process does not exit. A failure during metric setup does not throw out of `initializeTracing()`.

**Verification**: Run the app with `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:1` and make requests. Responses must be correct. In the config test, a fake `PeriodicExportingMetricReader` that throws makes `initializeTracing()` return `undefined` without throwing (existing failure-isolation test pattern).

**Validates: Requirements 8.5, 3.2**

### Property 17: Export Interval

**Statement**: The reader exports at most once per 60 s per process (`exportIntervalMillis === 60000`, `exportTimeoutMillis <= exportIntervalMillis`), so each Cloud Monitoring time series receives at most one point per minute from a pod.

**Verification**: Config test on the reader options.

**Validates: Requirements 8.4**

## Error Handling

### Error Scenario 1: Database Connection Failure

**Condition**: PostgreSQL is unreachable when the application starts or during operation.
**Response**: The `pg.Pool` will throw a connection error. The route handler catches this, logs the error via Pino (with trace_id), calls `span.recordException(error)`, sets the span status to ERROR, and returns a 500 response.
**Recovery**: The connection pool automatically retries connections. When PostgreSQL becomes available, new connections are established without restarting the application.

### Error Scenario 2: OTLP Exporter Unreachable (Collector Down)

**Condition**: The OpenTelemetry Collector sidecar is not running or unreachable on localhost:4317.
**Response**: The `BatchSpanProcessor` will buffer spans in memory and retry exports with exponential backoff. The application continues to serve requests normally — tracing failure does NOT affect application availability.
**Recovery**: When the collector comes back online, buffered spans are exported. If the buffer fills up (memory pressure), oldest spans are dropped and a warning is logged.

### Error Scenario 3: Invalid Request Body

**Condition**: A client sends a request with missing or invalid fields (e.g., empty title, title exceeding 255 chars).
**Response**: The validation function returns `{ valid: false, errors: [...] }`. The route handler returns a 400 response with an `ErrorResponse` body listing the validation errors.
**Recovery**: The client can correct the request and retry. No database operations are performed for invalid requests.

### Error Scenario 4: Todo Not Found

**Condition**: A client requests, updates, or deletes a todo with an ID that does not exist in the database.
**Response**: The database query returns zero rows. The route handler returns a 404 response with an `ErrorResponse` body (code: "NOT_FOUND").
**Recovery**: No recovery needed — this is expected application behavior for valid but non-existent resources.

### Error Scenario 5: Node Service Account Misconfigured

**Condition**: The GKE node pool's service account does not have the `roles/cloudtrace.agent` IAM role, or the node pool lacks the `cloud-platform`/`trace.append` access scope.
**Response**: The collector cannot authenticate to the Cloud Trace API. Traces are not exported to Cloud Trace, but the application continues to function normally.
**Recovery**: Grant `roles/cloudtrace.agent` to the node pool's service account and ensure the node pool has the `cloud-platform` (or `trace.append`) access scope (recreate the node pool if scopes must change). Restart the pod.

### Error Scenario 6: Metric Export to Collector Fails

**Condition**: The collector sidecar is down or not ready, or an OTLP metric export exceeds the 30 s timeout.
**Response**: `PeriodicExportingMetricReader` logs the failure through the OTel `diag` logger and continues on its timer. Request handling is not affected because recording only updates in-memory state and export runs off the request path.
**Recovery**: The next successful export sends cumulative totals, so counts are not lost. Only the time resolution of the failed interval is lost. Memory use stays bounded by the number of streams (about 30), not by the number of requests.

### Error Scenario 7: Node SA Lacks roles/monitoring.metricWriter

**Condition**: `dev-gke@gcp-poc-app-dev.iam.gserviceaccount.com` has no `roles/monitoring.metricWriter` binding.
**Response**: The collector's `googlecloud` exporter gets `PermissionDenied` on `CreateTimeSeries` and logs it in the `otel-collector` container log. The traces pipeline and the app are unaffected.
**Recovery**: Add the IAM binding (see Component 6). No pod restart is needed because the exporter retries on the next batch. IAM propagation can take a few minutes.

### Error Scenario 8: Metrics Land on the Wrong Monitored Resource

**Condition**: `OTEL_RESOURCE_ATTRIBUTES` is missing or the `resourcedetection` processor is not in the metrics pipeline, so `k8s.pod.name`, `k8s.container.name` or the location are absent.
**Response**: The exporter maps points to `k8s_pod`, `k8s_node`, `k8s_cluster` or `generic_node`. The metric still exists but is not found under the **Kubernetes Container** resource in Metrics Explorer. If two pods map to the same resource and labels, Cloud Monitoring can reject points as duplicate or out-of-order writes.
**Recovery**: Fix the env or the collector config and roll out the deployment. Old series remain under the other resource type until they expire.

### Error Scenario 9: Write Rate or Out-of-Order Errors in Cloud Monitoring

**Condition**: Points for the same series are written more often than every 5 s (for example if the interval is lowered), or a restarted pod reuses identical resource labels with a new start time.
**Response**: Cloud Monitoring rejects those points (`INVALID_ARGUMENT`, "written more frequently than the maximum sampling period" or "out of order"). The collector logs the error and drops them.
**Recovery**: Keep `exportIntervalMillis` at 60 s. The pod name in the resource changes on every restart, which keeps series distinct.

### Error Scenario 10: Semconv Opt-In Missing

**Condition**: `OTEL_SEMCONV_STABILITY_OPT_IN` is not set on the todo-api container.
**Response**: instrumentation-http records only the legacy `http.server.duration` (ms), which the Drop View removes, so no latency metric reaches Cloud Monitoring. Traces are unaffected.
**Recovery**: Set the env var to `http/dup` and restart the pod. The config test checks for the env var in `k8s/deployment.yaml`.

## Testing Strategy

### Unit Testing Approach

Unit tests cover validation logic and business logic functions that do not require database or network access:

- **Validation tests**: Test `validateCreateTodoInput` and `validateUpdateTodoInput` with valid inputs, invalid inputs (empty title, oversized title, missing fields), and edge cases (null, undefined, wrong types).
- **Response formatting tests**: Test that error responses conform to the `ErrorResponse` structure.
- **Configuration tests**: Test that `TracingConfig` parsing handles environment variables correctly.

**Coverage goal**: 90%+ for validation and utility modules.

### Property-Based Testing Approach

Use property-based testing to verify invariants of the validation functions and the CRUD lifecycle:

**Property Test Library**: fast-check

**Properties to test**:
1. For any valid `CreateTodoInput`, `validateCreateTodoInput` returns `{ valid: true, data: <input> }` with no mutations to the input.
2. For any string longer than 255 characters as title, `validateCreateTodoInput` returns `{ valid: false }`.
3. For any `UpdateTodoInput` with all fields undefined/absent, `validateUpdateTodoInput` returns `{ valid: false }` (at least one field required).
4. For any valid todo, the create → get → update → delete lifecycle returns consistent data at each step.
5. For any generated sequence of requests over the five routes, per-key histogram counts equal the expected tally (Property 7), bucket counts sum to `count` (Property 8), all durations are non-negative (Property 10), `http.route` is absent or a template (Property 12), and the attribute set is bounded (Property 13).
6. For any generated path (digits, strings, query strings, unknown paths), no exported `http.route` contains a concrete ID (Property 12).

### Metrics Unit and Config Testing Approach

- **`test/http-metrics.test.js`** (new): `MeterProvider` with `InMemoryMetricExporter` (cumulative) and the Views from `buildMetricViews()`. HttpInstrumentation and ExpressInstrumentation are enabled before `app.js` is loaded, and `pool.query` is mocked. The test checks that a request produces `http.server.request.duration` (unit `s`) with `http.route`, `http.request.method` and `http.response.status_code`, `count` 1, and boundaries equal to `HTTP_SERVER_DURATION_BUCKETS`, and that `http.server.duration` is not exported. If the in-process patching does not take effect under vitest, the test uses a child-process setup (see Example Usage).
- **`test/tracing-config.test.js`** (extended): fakes for `@opentelemetry/exporter-metrics-otlp-grpc` and `@opentelemetry/sdk-metrics`, and `resourceFromAttributes` instead of `Resource`. New cases check that the metric exporter URL equals the trace exporter URL (default and env override), `exportIntervalMillis === 60000`, `exportTimeoutMillis <= exportIntervalMillis`, `views` contains the bucket View and Drop Views, and a throwing metric reader leaves `initializeTracing()` returning `undefined`.
- **Manifest/config checks** (extended or new test): `k8s/deployment.yaml` sets `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup` and `OTEL_RESOURCE_ATTRIBUTES` on the todo-api container. The collector config in `k8s/otel-collector-configmap.yaml` and the root `otel-collector-config.yaml` are identical, both define the `metrics` pipeline `[otlp] -> [resourcedetection, resource, batch] -> [googlecloud]`, and the `traces` pipeline is unchanged.
- **Regression**: all existing tracing and log-correlation tests pass with the env var set (Property 15).

### Integration Testing Approach

Integration tests verify the complete request-to-trace pipeline:

1. **API integration tests**: Start the application with a test PostgreSQL instance. Make HTTP requests to each CRUD endpoint and verify response status codes and bodies. Use `supertest` for HTTP testing.
2. **Tracing integration tests**: Start the application with a mock OTLP collector (or the OpenTelemetry Collector in-memory exporter). Make HTTP requests and verify that spans are produced with the correct names, attributes, and parent-child relationships.
3. **Log correlation tests**: Make HTTP requests and capture stdout logs. Verify that log entries contain `trace_id` and `span_id` fields matching the produced traces.
4. **End-to-end test (manual)**: Deploy to GKE, make requests, and verify traces appear in Cloud Trace UI with the correct service name and span hierarchy.
5. **Metrics end-to-end (manual)**: After deploying, generate traffic over all five routes for at least 3 minutes (for example 5 req/s). In Metrics Explorer, `workload.googleapis.com/http.server.request.duration` appears under **Kubernetes Container** with `cluster_name=example-private-cluster`, `namespace_name=todo-app`, `container_name=todo-api`. Grouped by `http_route`, only `/todos` and `/todos/:id` appear, and the 95th/99th percentile aligners return values in seconds. `gcloud monitoring time-series list` (or the API) shows `explicitBuckets.bounds` equal to the configured boundaries. The collector log shows no `PermissionDenied` or "written more frequently" errors.

## Performance Considerations

- **Connection pooling**: PostgreSQL pool size of 10 connections is sufficient for a PoC. Monitor pool utilization if extending.
- **Batch span processor**: Default batch size (512 spans) and export timeout (5s) balance latency vs. throughput. Spans are exported asynchronously and do not block the request path.
- **Pino logger**: Pino is asynchronous and uses minimal CPU per log entry. Pretty-print is disabled in production (JSON to stdout) for performance and Cloud Logging compatibility.
- **Auto-instrumentation overhead**: The overhead of OpenTelemetry auto-instrumentation is typically <5% of request latency for I/O-bound applications. Database spans add negligible overhead since `pg` instrumentation only wraps query execution.
- **Sidecar collector**: Running the collector as a sidecar adds ~50MB memory overhead per pod. For a PoC with a single pod, this is acceptable. For production with many pods, a DaemonSet or gateway deployment pattern would be more efficient.
- **Histogram recording cost**: each request does one attribute-set lookup and one bucket search over 15 boundaries. Memory is per stream, not per request: about 30 streams x 16 buckets per pod.
- **Metric export volume and cost**: one point per series per 60 s. With about 30 series per pod, that is about 43,200 points per pod per day. Cloud Monitoring bills custom (`workload.googleapis.com`) distribution metrics by ingested bytes. At this volume the cost is small, but each extra label value or pod multiplies the number of series. That is why the attribute set is kept bounded and out-of-scope metrics are dropped.
- **Percentile resolution**: p95/p99 accuracy is limited by bucket width. If observed latencies cluster outside the dense 0.05 s to 0.3 s range, adjust `HTTP_SERVER_DURATION_BUCKETS`. Changing the boundaries changes the stored bucket layout, and Cloud Monitoring percentile alignment still works across the change.
- **Collector**: the metrics pipeline shares the receiver and batch processor. `resourcedetection` queries the metadata server once at startup and caches the result.

## Security Considerations

- **Parameterized queries**: All SQL queries use parameterized inputs (`$1`, `$2`, etc.) to prevent SQL injection. No string concatenation is used for query construction.
- **Input validation**: All request bodies are validated before database operations. Title length, description length, and field types are checked.
- **Node service account**: The collector authenticates to Cloud Trace with the GKE node pool's service account via Application Default Credentials, avoiding key files in the container image. Note that all pods on the node share this identity.
- **Private IP database access**: Cloud SQL is reached over its private IP within the VPC (Private Service Access); it is not exposed on a public IP.
- **No secrets in code**: Database credentials and configuration are provided via environment variables (Kubernetes Secrets), not hardcoded in application code.
- **Log content**: Pino logs do not include sensitive data. Only todo content (title, description) is logged, which is user-provided data in a PoC context. In production, consider redacting PII.
- **Collector authentication**: The collector uses the node's service account (via the metadata server and ADC) to authenticate to Cloud Trace API. No explicit credentials are passed in the collector config.
- **Metrics IAM, least privilege**: the node SA gets only `roles/monitoring.metricWriter` (write time series and create custom metric descriptors). It gets no read or admin roles. As with `roles/cloudtrace.agent`, every pod on the node pool can use this identity. That is acceptable for the PoC, and Workload Identity is the production alternative.
- **No sensitive data in metric labels**: labels are limited to method, route template, status code, scheme and protocol version (Property 13). Raw URLs, query strings, client IPs, user agents and todo IDs or titles never become labels, so todo content cannot leak into Cloud Monitoring.
- **OTLP endpoint**: metrics, like traces, are sent over plaintext gRPC to `localhost` inside the pod. The collector's `0.0.0.0:4317` listener is not exposed by the Service, which only exposes `:8080`.

## Dependencies

### Application Dependencies (package.json)

| Package | Purpose | Version (indicative) |
|---------|---------|---------------------|
| `express` | Web framework for REST API | ^4.18 |
| `pg` | PostgreSQL client for Node.js | ^8.11 |
| `pino` | High-performance structured logger | ^9.0 |
| `pino-http` | HTTP request logging middleware for Pino | ^9.0 |

### OpenTelemetry Dependencies

| Package | Purpose | Version (indicative) |
|---------|---------|---------------------|
| `@opentelemetry/sdk-node` | OpenTelemetry SDK for Node.js | ^0.200+ |
| `@opentelemetry/auto-instrumentations-node` | Auto-instrumentation for Express, HTTP, pg, Pino | ^0.60+ |
| `@opentelemetry/exporter-trace-otlp-grpc` | OTLP gRPC trace exporter | ^0.200+ |
| `@opentelemetry/resources` | Resource attributes (service.name, etc.) via `resourceFromAttributes` | ^2.0.0 (bumped from ^1.30.0 to match sdk-node@0.200 / sdk-metrics@2.0) |
| `@opentelemetry/sdk-metrics` | MeterProvider types, `PeriodicExportingMetricReader`, `AggregationType`, `InMemoryMetricExporter` (tests) | ^2.0.0 (new direct dependency, same version sdk-node@0.200 uses) |
| `@opentelemetry/exporter-metrics-otlp-grpc` | OTLP gRPC metric exporter to the sidecar | ^0.200.0 (new, aligned with sdk-node@0.200.0) |
| `@opentelemetry/instrumentation-http` | Records `http.server.request.duration` (already installed through auto-instrumentations-node, 0.202.0) | no direct dependency needed; tests can require it from the auto-instrumentations tree |

### Infrastructure Dependencies

| Dependency | Purpose |
|-----------|---------|
| PostgreSQL 15+ | Database for todo storage |
| Google Kubernetes Engine (GKE) | Container orchestration |
| OpenTelemetry Collector (google-built) | Trace pipeline sidecar |
| GCP Cloud Trace | Distributed tracing backend |
| GCP Cloud Logging | Structured log aggregation |
| GKE node pool service account | Authentication to Cloud Trace via ADC (`roles/cloudtrace.agent`) |
| GCP Cloud Monitoring | Stores `workload.googleapis.com/http.server.request.duration` and computes p95/p99 |
| `roles/monitoring.metricWriter` on `dev-gke@gcp-poc-app-dev.iam.gserviceaccount.com` | Lets the collector write time series via the same node-SA ADC |
| Collector contrib `resourcedetection` processor (`gcp` detector) | Adds location and cluster name for `k8s_container` mapping (included in `otel/opentelemetry-collector-contrib:0.120.0`) |
| Cloud SQL private IP (Private Service Access) | Private connectivity from GKE (VPC-native) to PostgreSQL |

### Development Dependencies

| Package | Purpose |
|-----------|---------|
| `vitest` | Test framework |
| `supertest` | HTTP integration testing |
| `fast-check` | Property-based testing |
