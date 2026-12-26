"use client";

import React, { useState, type ComponentProps } from "react";

export function AccountFieldV4({ defaultValue = "", ...props }: ComponentProps<"input">) {
  const [value, setValue] = useState(defaultValue);
  return <input {...props} value={value} onChange={event => setValue(event.target.value)} />;
}
