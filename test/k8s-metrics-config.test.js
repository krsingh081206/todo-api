// Manifest/config consistency tests for the metrics rollout
// (Requirements 8.6, 8.7). Parses k8s/deployment.yaml and both collector
// configs (root otel-collector-config.yaml and the ConfigMap's config.yaml).
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const root = path.join(__dirname, '..');
const readYaml = (rel) => YAML.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

const deployment = readYaml('k8s/deployment.yaml');
const configMap = readYaml('k8s/otel-collector-configmap.yaml');
const rootCollectorConfig = readYaml('otel-collector-config.yaml');
const configMapCollectorConfig = YAML.parse(configMap.data['config.yaml']);

const todoApi = deployment.spec.template.spec.containers.find((c) => c.name === 'todo-api');
const env = todoApi.env;
const envIndex = (name) => env.findIndex((e) => e.name === name);
const envVar = (name) => env.find((e) => e.name === name);

describe('k8s/deployment.yaml todo-api env (Requirement 8.7)', () => {
  it('sets OTEL_SEMCONV_STABILITY_OPT_IN=http/dup', () => {
    expect(envVar('OTEL_SEMCONV_STABILITY_OPT_IN')).toEqual({
      name: 'OTEL_SEMCONV_STABILITY_OPT_IN',
      value: 'http/dup',
    });
  });

  it('sets K8S_POD_NAME and K8S_NAMESPACE_NAME from the downward API', () => {
    expect(envVar('K8S_POD_NAME').valueFrom).toEqual({ fieldRef: { fieldPath: 'metadata.name' } });
    expect(envVar('K8S_NAMESPACE_NAME').valueFrom).toEqual({
      fieldRef: { fieldPath: 'metadata.namespace' },
    });
  });

  it('sets OTEL_RESOURCE_ATTRIBUTES after the vars it references', () => {
    expect(envVar('OTEL_RESOURCE_ATTRIBUTES').value).toBe(
      'k8s.pod.name=$(K8S_POD_NAME),k8s.namespace.name=$(K8S_NAMESPACE_NAME),k8s.container.name=todo-api'
    );
    const attrsIdx = envIndex('OTEL_RESOURCE_ATTRIBUTES');
    expect(envIndex('K8S_POD_NAME')).toBeGreaterThanOrEqual(0);
    expect(envIndex('K8S_NAMESPACE_NAME')).toBeGreaterThanOrEqual(0);
    expect(attrsIdx).toBeGreaterThan(envIndex('K8S_POD_NAME'));
    expect(attrsIdx).toBeGreaterThan(envIndex('K8S_NAMESPACE_NAME'));
  });

  it('keeps OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4317', () => {
    expect(envVar('OTEL_EXPORTER_OTLP_ENDPOINT').value).toBe('http://localhost:4317');
  });
});

describe('collector config (Requirement 8.6)', () => {
  it('ConfigMap config.yaml is identical to the root otel-collector-config.yaml', () => {
    expect(configMapCollectorConfig).toEqual(rootCollectorConfig);
  });

  it.each([
    ['root', rootCollectorConfig],
    ['configmap', configMapCollectorConfig],
  ])('%s: defines resourcedetection and the metrics pipeline', (_label, cfg) => {
    expect(cfg.processors.resourcedetection).toEqual({
      detectors: ['gcp'],
      timeout: '5s',
      override: false,
    });
    expect(cfg.service.pipelines.metrics).toEqual({
      receivers: ['otlp'],
      processors: ['resourcedetection', 'resource', 'batch'],
      exporters: ['googlecloud'],
    });
  });

  it.each([
    ['root', rootCollectorConfig],
    ['configmap', configMapCollectorConfig],
  ])('%s: traces pipeline and googlecloud exporter are unchanged', (_label, cfg) => {
    expect(cfg.service.pipelines.traces).toEqual({
      receivers: ['otlp'],
      processors: ['resource', 'batch'],
      exporters: ['googlecloud'],
    });
    // No explicit credentials: the exporter relies on ADC from the node SA.
    expect(cfg.exporters).toHaveProperty('googlecloud');
    expect(cfg.exporters.googlecloud).toBeNull();
  });
});
