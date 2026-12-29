import plugin from 'tailwindcss/plugin';

export default plugin(({ matchVariant }) => {
  for (const variant of ['group-focus-within', 'not-group-focus-within']) {
    matchVariant(
      variant,
      (_, { modifier }) => {
        const name = modifier ? `group/${modifier}` : 'group';
        const group = `.${name.replace(/[^\w-]/g, '\\$&')}`;
        return variant === 'group-focus-within'
          ? `:where(${group}:focus-within) &`
          : `&:not(:where(${group}):focus-within :where(&))`;
      },
      { values: { DEFAULT: '' } },
    );
  }
});
