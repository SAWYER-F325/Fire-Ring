// The loopback port is shared by every account on the computer: while Fire Ring
// is closed, any program may sit on it. Before a hook sends what you typed, it
// asks /hello and checks the answer, which only the bridge that wrote the token
// can give. The token itself is never shown to whoever is listening.
import crypto from 'node:crypto';

export const proofOf = (token, question) => crypto.createHmac('sha256', token).update('fire-ring ' + question).digest('hex');
