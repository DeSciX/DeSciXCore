/**
 * The fake of @aws-sdk/client-sesv2 the mail tests install with mock.module('@aws-sdk/client-sesv2', ...),
 * and the one valid mail config the tests share. Nothing here reaches AWS.
 *
 *   const sent = [];            // each sent message as text, line breaks LF (SES receives CRLF)
 *   const commands = [];        // each SendEmailCommand input, as the SDK was handed it
 *   mock.module('@aws-sdk/client-sesv2', { namedExports: sesNamedExports(sent, { commands }) });
 *
 * `answer(n)` is SES's reply for the n-th send; `clients` records each client built (region, credentials).
 */

/** A valid mail configuration (config.js MAIL_CONFIG_KEYS); fixture values only. */
export const MAIL_FIXTURE_CONFIG = Object.freeze({
    MAIL_FROM_ADDRESS: 'router@fixture.invalid',
    MAIL_REPLY_TO: 'reply@fixture.invalid',
    AWS_SES_REGION: 'us-east-1',
    SES_CONFIGURATION_SET: 'fixture-set',
    AWS_SES_ACCESS_KEY_ID: 'fixture-access-key-id',
    AWS_SES_SECRET_ACCESS_KEY: 'fixture-secret-access-key',
});

export function sesNamedExports(sent, { commands = [], clients = [], answer = (n) => ({ MessageId: `ses-id-${n}` }) } = {}) {
    const state = { answer };
    class SendEmailCommand { constructor(input) { this.input = input; } }
    class SESv2Client {
        constructor(options) { clients.push(options); }
        async send(command) {
            commands.push(command.input);
            sent.push(Buffer.from(command.input.Content.Raw.Data).toString('utf8').replace(/\r\n/g, '\n'));
            return state.answer(sent.length);
        }
    }
    const exports = { SESv2Client, SendEmailCommand };
    Object.defineProperty(exports, 'setAnswer', { enumerable: false, value: (fn) => { state.answer = fn; } });
    return exports;
}

/**
 * A sent message with each base64 body part replaced by its decoded text (line breaks LF), for tests that assert on body
 * content (the wire form itself is asserted in send-email-transfer-encoding.test.js).
 */
export function readable(message) {
    return message.replace(/(Content-Transfer-Encoding: base64\n\n)([A-Za-z0-9+/=\n]*)/g, (_m, head, b64) =>
        `${head}${Buffer.from(b64.replace(/\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')}${b64.endsWith('\n') ? '\n' : ''}`);
}
