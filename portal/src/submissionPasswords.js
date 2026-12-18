import { createDecipheriv } from 'node:crypto';

export function createSubmissionPasswordReader(container, secrets) {
  return async (projectName, meetingId) => {
    const id = `meetingSecurity-${projectName}-${meetingId}`;
    const { resource } = await container.item(id, projectName).read();
    if (resource?.type !== 'meetingSecurity' || resource.projectName !== projectName ||
        resource.meetingId !== meetingId || resource.passwordEnabled !== true) return null;

    const encryption = resource.passwordEncryption;
    if (encryption?.algorithm !== 'AES-256-GCM' || !encryption.keySecretName || !encryption.keyVersion) return {};
    try {
      const secret = await secrets.getSecret(encryption.keySecretName, { version: encryption.keyVersion });
      const key = Buffer.from(secret.value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encryption.iv, 'base64'), { authTagLength: 16 });
      decipher.setAuthTag(Buffer.from(encryption.authTag, 'base64'));
      const password = Buffer.concat([decipher.update(Buffer.from(encryption.ciphertext, 'base64')), decipher.final()]).toString('utf8');
      return { password };
    } catch {
      // Keep the protected status so the page can show the fallback when decryption fails.
      return {};
    }
  };
}
