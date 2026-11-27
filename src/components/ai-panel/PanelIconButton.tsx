import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { IconButton } from "../ui";

interface PanelIconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  children: ReactNode;
}

/**
 * An icon button of the AI panel: the app `IconButton` with its tooltip,
 * in the Tab order (the panel keeps normal Tab navigation). It forwards its
 * ref and props, so that assistant-ui primitives can render it with `asChild`.
 */
export const PanelIconButton = forwardRef<HTMLButtonElement, PanelIconButtonProps>(
  ({ label, ...props }, ref) => (
    <IconButton ref={ref} title={label} type="button" tabIndex={0} {...props} />
  ),
);
PanelIconButton.displayName = "PanelIconButton";
