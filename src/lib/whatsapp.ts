// One place for the WhatsApp number and the hello it opens with.
// wa.me opens the WhatsApp app on phones and WhatsApp Web on desktops.
export const WHATSAPP_NUMBER = '46730787990';

export const WHATSAPP_HELLO =
  "Hi Nitin, I found your website and I'd like to talk about a platform project.";

export function whatsappLink(text: string = WHATSAPP_HELLO): string {
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}

// Turns what someone typed into the contact form into a WhatsApp message.
// Empty fields are left out; with nothing typed it falls back to the hello.
export function whatsappMessage(name: string, topic: string, message: string): string {
  const lines: string[] = [];
  const n = name.trim();
  const t = topic.trim();
  const m = message.trim();
  lines.push(n ? `Hi Nitin, I'm ${n}.` : 'Hi Nitin,');
  if (t) lines.push(`It's about: ${t}`);
  if (m) lines.push('', m);
  return t || m ? lines.join('\n') : WHATSAPP_HELLO;
}
