// AWS hosts: which are accepted, and what a request to one is signed for.
//
// The host of a request decides which service and region its signature is
// good for, so only a service's own endpoint is accepted: a host with more
// labels (a bucket, an API Gateway, an instance) is refused. See
// docs/design.md, "Kinds".

/** `<service>.<region>.amazonaws.com`. The service is one DNS label. */
const REGIONAL = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.((?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-[0-9])\.amazonaws\.com$/

/** The services with one endpoint for all regions, `<service>.amazonaws.com`. They sign for us-east-1. */
const GLOBAL_SERVICES = ['iam', 'sts', 'route53', 'cloudfront', 'organizations']

/**
 * The services whose signing name is not the label of their host, from the
 * metadata in AWS's own SDK (aws-sdk 2.1693.0). A service that is missing
 * here is signed under a wrong name, and AWS refuses the request.
 */
const SIGNING_NAMES = new Map([
  ['appconfigdata', 'appconfig'],
  ['aps-workspaces', 'aps'],
  ['appstream2', 'appstream'],
  ['bedrock-agent', 'bedrock'],
  ['bedrock-agent-runtime', 'bedrock'],
  ['bedrock-runtime', 'bedrock'],
  ['cloudhsmv2', 'cloudhsm'],
  ['contact-lens', 'connect'],
  ['email', 'ses'],
  ['forecastquery', 'forecast'],
  ['mail-manager', 'ses'],
  ['memory-db', 'memorydb'],
  ['models-v2-lex', 'lex'],
  ['oidc', 'sso-oauth'],
  ['personalize-events', 'personalize'],
  ['personalize-runtime', 'personalize'],
  ['pinpoint', 'mobiletargeting'],
  ['runtime-v2-lex', 'lex'],
])

export interface AwsSigning {
  /** The service's signing name, for example `ses` for the host `email.eu-west-1.amazonaws.com`. */
  service: string
  region: string
}

/** What a request to `host` is signed for, or null if the host is not one that tool-permit sends to. */
export function awsSigning(host: string): AwsSigning | null {
  if (GLOBAL_SERVICES.some((service) => host === `${service}.amazonaws.com`)) {
    return { service: host.slice(0, host.indexOf('.')), region: 'us-east-1' }
  }
  const match = REGIONAL.exec(host)
  if (match === null) return null
  const [, label, region] = match as unknown as [string, string, string]
  // A FIPS endpoint is the same service under another host name. It would be
  // signed under a wrong name, and the shipped rules name hosts without it.
  if (label.endsWith('-fips')) return null
  return { service: SIGNING_NAMES.get(label) ?? label, region }
}
