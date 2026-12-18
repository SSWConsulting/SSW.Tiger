// Storage Account - Required by Azure Function App
// Stores: Function code, logs, trigger state


param project string
param environment string
param location string = resourceGroup().location
param costCategoryTag object
param managedIdentityPrincipalId string
param manageTranscriptUploadRoles bool = false

// Storage account names must be 3-24 chars, lowercase alphanumeric only
var baseName = toLower(replace(replace('sa${project}${environment}', '-', ''), '_', ''))
var name = length(baseName) > 24 ? substring(baseName, 0, 24) : baseName

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: name
  location: location
  tags: costCategoryTag
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

// Queue service for Function App messaging
resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

// Queue for transcript notifications from Graph webhook
resource transcriptQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: 'transcript-notifications'
}

resource transcriptSubmissions 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'transcript-submissions'
  properties: { publicAccess: 'None' }
}

resource transcriptBlobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (manageTranscriptUploadRoles) {
  name: guid(transcriptSubmissions.id, managedIdentityPrincipalId, 'transcript-blob-data-contributor')
  scope: transcriptSubmissions
  properties: {
    principalId: managedIdentityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
  }
}

resource transcriptQueueSender 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (manageTranscriptUploadRoles) {
  name: guid(transcriptQueue.id, managedIdentityPrincipalId, 'transcript-queue-message-sender')
  scope: transcriptQueue
  properties: {
    principalId: managedIdentityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a')
  }
}

output name string = storageAccount.name
output id string = storageAccount.id
output primaryEndpoints object = storageAccount.properties.primaryEndpoints
output blobEndpoint string = storageAccount.properties.primaryEndpoints.blob
