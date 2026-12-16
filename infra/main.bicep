// Project T.I.G.E.R. - Main Infrastructure Orchestration
// Transcript Intelligence Group Event Reasoning
//
// Deploys to EXISTING resource group: SSW.Transcript-Intelligence-Group-Event-Reasoning.Dev
// Images pulled from ghcr.io (GitHub Container Registry)

targetScope = 'resourceGroup'

type CostCategoryTag = {
  'cost-category': 'dev/test' | 'value' | 'core'
}

@description('Project name prefix for all resources')
param project string

@description('Environment: dev or prod')
param environment string

@description('Dashboard hostname shared by the Function App and processor. Switch to portal.sswtiger.com after DNS and HTTPS are ready.')
param dashboardBaseUrl string = environment == 'staging' ? 'dashboards.sswtiger.com' : 'dashboards-${environment}.sswtiger.com'

@description('Report container. Switch from $web to reports after Portal migration validation.')
param dashboardContainer string = '$web'

@description('Cost category tag for billing')
param costCategoryTag CostCategoryTag

@description('Azure region for all resources')
param location string = resourceGroup().location

@description('GitHub organization/username for container registry')
param githubOrg string

@description('Container image tag')
param imageTag string = 'latest'

@description('Claude model ID for the processor')
param claudeModel string = 'claude-opus-4-5-20251101'

@description('Transcript hub repo (owner/repo) for raw .vtt archiving. Empty disables publishing.')
param transcriptHubRepo string = ''

@description('GitHub App ID for the transcript hub publisher')
param transcriptHubAppId string = ''

@description('Installation ID of that App on the transcript hub repo')
param transcriptHubAppInstallationId string = ''

@description('Unique suffix for deployment names')
param suffix string = take(uniqueString(utcNow()), 6)

@description('Skip Logic App deployment to preserve Portal configuration')
param deployLogicApp bool = false

@description('Manage the Key Vault Secrets User assignment. Requires Owner or User Access Administrator.')
param manageKeyVaultRoleAssignment bool = false

@description('Manage the existing identity’s transcript upload Blob and Queue roles. Requires role assignment permissions.')
param manageTranscriptUploadRoles bool = false


var containerImage = 'ghcr.io/${githubOrg}/tiger-processor:${imageTag}'

// 1. Managed Identity - Used by all services for RBAC
module id 'modules/managedIdentity.bicep' = {
  name: 'provision-managed-identity-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
  }
}

// 2. Key Vault - Secure storage for all secrets
module kv 'modules/keyVault.bicep' = {
  name: 'provision-keyvault-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
  }
}

// 3. Key Vault Role Assignment - Grant managed identity access to secrets
module kvRoleAssignment 'modules/keyVaultRoleAssignment.bicep' = if (manageKeyVaultRoleAssignment) {
  name: 'provision-keyvault-role-assignment-${suffix}'
  params: {
    keyVaultName: kv.outputs.name
    principalId: id.outputs.principalId
    roleName: 'Key Vault Secrets User'
  }
}

// 4a. Storage Account - Required by Function App runtime only
module storage 'modules/storage.bicep' = {
  name: 'provision-storage-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    managedIdentityPrincipalId: id.outputs.principalId
    manageTranscriptUploadRoles: manageTranscriptUploadRoles
    location: location
  }
}

// 4b. Dashboard Storage - Static website hosting for meeting dashboards
module dashboardStorage 'modules/dashboardStorage.bicep' = {
  name: 'provision-dashboard-storage-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
  }
}

// 4c. Cosmos DB - Meeting metadata and consolidated analysis
module cosmosDb 'modules/cosmosDb.bicep' = {
  name: 'provision-cosmos-db-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
    managedIdentityPrincipalId: id.outputs.principalId
  }
}

// 5. Monitoring - Log Analytics + Application Insights
module monitoring 'modules/monitoring.bicep' = {
  name: 'provision-monitoring-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
  }
}

// 6. Container App Environment + Job - Runs the Claude processor
module containerApp 'modules/containerApp.bicep' = {
  name: 'provision-container-app-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
    keyVaultName: kv.outputs.name
    containerImage: containerImage
    ghcrUsername: githubOrg
    managedIdentityId: id.outputs.id
    managedIdentityClientId: id.outputs.clientId
    logAnalyticsCustomerId: monitoring.outputs.logAnalyticsCustomerId
    logAnalyticsPrimaryKey: monitoring.outputs.logAnalyticsPrimaryKey
    claudeModel: claudeModel
    dashboardStorageAccountName: dashboardStorage.outputs.name
    dashboardBaseUrl: dashboardBaseUrl
    dashboardContainer: dashboardContainer
    cosmosEndpoint: cosmosDb.outputs.endpoint
    transcriptHubRepo: transcriptHubRepo
    transcriptHubAppId: transcriptHubAppId
    transcriptHubAppInstallationId: transcriptHubAppInstallationId
  }
}

// 7. Logic App - Teams notification via meeting chat
// Conditional: skip to preserve Portal-configured workflow definition
module logicApp 'modules/logicApp.bicep' = if (deployLogicApp) {
  name: 'provision-logic-app-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
  }
}

// 8. Function App - Webhook receiver, triggers Container App Job
module functionApp 'modules/functionApp.bicep' = {
  name: 'provision-function-app-${suffix}'
  params: {
    project: project
    environment: environment
    costCategoryTag: costCategoryTag
    location: location
    storageAccountName: storage.outputs.name
    keyVaultName: kv.outputs.name
    keyVaultUrl: kv.outputs.keyVaultUrl
    containerAppJobName: containerApp.outputs.jobName
    containerAppJobResourceGroup: resourceGroup().name
    containerAppJobImage: containerImage
    managedIdentityId: id.outputs.id
    managedIdentityClientId: id.outputs.clientId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    dashboardStorageAccountName: dashboardStorage.outputs.name
    dashboardBaseUrl: dashboardBaseUrl
    dashboardContainer: dashboardContainer
    cosmosEndpoint: cosmosDb.outputs.endpoint
    claudeModel: claudeModel
    transcriptHubRepo: transcriptHubRepo
    transcriptHubAppId: transcriptHubAppId
    transcriptHubAppInstallationId: transcriptHubAppInstallationId
  }
}

output keyVault object = {
  name: kv.outputs.name
  uri: kv.outputs.keyVaultUrl
}

output storage object = {
  name: storage.outputs.name
  blobEndpoint: storage.outputs.blobEndpoint
}

output dashboardStorage object = {
  name: dashboardStorage.outputs.name
  staticWebsiteHost: dashboardStorage.outputs.staticWebsiteHost
}

output containerApp object = {
  environmentName: containerApp.outputs.environmentName
  jobName: containerApp.outputs.jobName
}

output functionApp object = {
  name: functionApp.outputs.name
  url: functionApp.outputs.endpoint
}

output managedIdentity object = {
  id: id.outputs.id
  principalId: id.outputs.principalId
  clientId: id.outputs.clientId
  name: id.outputs.name
}


output cosmosDb object = {
  endpoint: cosmosDb.outputs.endpoint
  accountName: cosmosDb.outputs.accountName
  databaseName: cosmosDb.outputs.databaseName
  containerName: cosmosDb.outputs.containerName
  projectPoliciesContainerName: cosmosDb.outputs.projectPoliciesContainerName
  meetingSecurityContainerName: cosmosDb.outputs.meetingSecurityContainerName
}

output monitoring object = {
  logAnalyticsName: monitoring.outputs.logAnalyticsName
  appInsightsName: monitoring.outputs.appInsightsName
}
