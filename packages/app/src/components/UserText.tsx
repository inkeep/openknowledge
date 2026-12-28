import type * as React from 'react';

type UserTextProps = Omit<React.ComponentProps<'bdi'>, 'dir'>;

export function UserText({ children, ...props }: UserTextProps) {
  return (
    <bdi translate="no" {...props}>
      {children}
    </bdi>
  );
}
