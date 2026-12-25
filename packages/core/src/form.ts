/**
 * The values of each field of a form, in the order they were sent. One pass
 * over the form: `getAll` for each key reads the whole form each time, so a
 * small body with many fields would hold the process for seconds.
 */
export const formFields = <Value extends FormDataEntryValue>(
  form: Iterable<[string, Value]>,
): Map<string, Value[]> => {
  const fields = new Map<string, Value[]>();
  for (const [name, value] of form) {
    const values = fields.get(name);
    if (values) values.push(value);
    else fields.set(name, [value]);
  }
  return fields;
};

/** A form as an object: a field sent twice is a list. */
export const formObject = (
  form: Iterable<[string, FormDataEntryValue]>,
): Record<string, unknown> =>
  Object.fromEntries(
    Array.from(formFields(form), ([name, values]) => [
      name,
      values.length > 1 ? values : values[0],
    ]),
  );
