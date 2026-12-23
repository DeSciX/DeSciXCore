/**
 * @descix/platform-api - the SES transport (the only code that talks to Amazon SES).
 *
 * sendRawViaSes sends one finished MIME message with SES v2 SendEmail, Content.Raw. The client is built from
 * the normalized mail config (config.js) with its credentials passed explicitly; tests pass a fake client.
 */

import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { emailError } from './address.js';

let cached = null;

/** The one SESv2 client for this config's region and credentials, rebuilt when any of the three changes. */
function clientFor(mail) {
    const signature = [mail.AWS_SES_REGION, mail.AWS_SES_ACCESS_KEY_ID, mail.AWS_SES_SECRET_ACCESS_KEY].join('\n');
    if (cached?.signature !== signature) {
        cached = {
            signature,
            client: new SESv2Client({
                region: mail.AWS_SES_REGION,
                credentials: {
                    accessKeyId: mail.AWS_SES_ACCESS_KEY_ID,
                    secretAccessKey: mail.AWS_SES_SECRET_ACCESS_KEY,
                },
            }),
        };
    }
    return cached.client;
}

/**
 * Send a finished MIME message. No FromEmailAddress is set: SES then reads the message's own From header (the
 * one owner of the From value, written by sendEmail, `DeSciX <address>`), display name included; a FromEmailAddress
 * replaces that header and drops the name.
 *
 * @param {ReturnType<import('./config.js').normalizeMailConfig>} mail - the normalized mail config
 * @param {{to: string, mime: string}} message - the one recipient and the message (line breaks are made CRLF here)
 * @param {{client?: {send: Function}}} [inject] - a client to use instead of the SES one (tests)
 * @returns {Promise<string>} SES's MessageId
 * @throws EMAIL_PROVIDER_NO_MESSAGE_ID when SES answers without one; the SDK's own error otherwise
 */
export async function sendRawViaSes(mail, { to, mime }, { client = clientFor(mail) } = {}) {
    const command = new SendEmailCommand({
        Destination: { ToAddresses: [to] },
        Content: { Raw: { Data: Buffer.from(mime.replace(/\r?\n/g, '\r\n'), 'utf8') } },
        ...(mail.SES_CONFIGURATION_SET === null ? {} : { ConfigurationSetName: mail.SES_CONFIGURATION_SET }),
    });
    const response = await client.send(command);
    const messageId = response?.MessageId;
    if (typeof messageId !== 'string' || messageId === '') {
        throw emailError('EMAIL_PROVIDER_NO_MESSAGE_ID',
            `SES accepted the message to ${to} but answered without a message id; the send cannot be recorded as sent.`);
    }
    return messageId;
}
