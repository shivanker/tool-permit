import { describe, expect, it } from 'vitest'
import { awsSigning } from './aws.ts'

describe('awsSigning', () => {
  it.each([
    ['lambda.us-east-1.amazonaws.com', 'lambda', 'us-east-1'],
    ['s3.eu-west-2.amazonaws.com', 's3', 'eu-west-2'],
    ['sts.ap-southeast-1.amazonaws.com', 'sts', 'ap-southeast-1'],
    ['cognito-idp.me-south-1.amazonaws.com', 'cognito-idp', 'me-south-1'],
    // A signing name that is not the host's label.
    ['email.eu-west-1.amazonaws.com', 'ses', 'eu-west-1'],
    ['bedrock-runtime.us-west-2.amazonaws.com', 'bedrock', 'us-west-2'],
    ['aps-workspaces.us-east-1.amazonaws.com', 'aps', 'us-east-1'],
    // One endpoint for all regions.
    ['iam.amazonaws.com', 'iam', 'us-east-1'],
    ['sts.amazonaws.com', 'sts', 'us-east-1'],
    ['route53.amazonaws.com', 'route53', 'us-east-1'],
    ['cloudfront.amazonaws.com', 'cloudfront', 'us-east-1'],
    ['organizations.amazonaws.com', 'organizations', 'us-east-1'],
  ])('%s is signed for %s in %s', (host, service, region) => {
    expect(awsSigning(host)).toEqual({ service, region })
  })

  it.each([
    ['a bucket', 'bucket.s3.eu-west-1.amazonaws.com'],
    ['an API Gateway', 'abc123.execute-api.us-east-1.amazonaws.com'],
    ['an instance', 'ec2-1-2-3-4.us-west-2.compute.amazonaws.com'],
    ['a service that has no global endpoint', 's3.amazonaws.com'],
    ['no service', 'amazonaws.com'],
    ['another partition', 'ec2.us-gov-west-1.amazonaws.com'],
    ['a FIPS endpoint', 'sts-fips.us-east-1.amazonaws.com'],
    ['China', 'ec2.cn-north-1.amazonaws.com.cn'],
    ['a host that only ends the same', 'ec2.us-east-1.evilamazonaws.com'],
    ['a host that goes on', 'ec2.us-east-1.amazonaws.com.evil.test'],
    ['a trailing dot', 'ec2.us-east-1.amazonaws.com.'],
    ['a port', 'ec2.us-east-1.amazonaws.com:443'],
    ['a user name', 'x@ec2.us-east-1.amazonaws.com'],
    ['capitals', 'EC2.us-east-1.amazonaws.com'],
    ['a service that starts with a hyphen', '-ec2.us-east-1.amazonaws.com'],
    ['a line feed at the end', 'ec2.us-east-1.amazonaws.com\n'],
    ['nothing', ''],
  ])('refuses %s', (_name, host) => {
    expect(awsSigning(host)).toBeNull()
  })
})
