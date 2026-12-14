import { text } from "@/i18n/text";
/** How a device shows: "<person>'s <device>" once its person has a name. A device name that
 * already starts with the person's name ("Jihoon MacBook Pro") does not repeat it. */
export function deviceLabel(device: { name: string; personName?: string | null }) {
  const person = device.personName?.trim();
  if (!person) return device.name;
  const own = device.name.startsWith(`${person} `)
    ? device.name.slice(person.length + 1).trim()
    : device.name;
  return text("general.device.owned", { person, device: own || device.name });
}
