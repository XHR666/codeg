import { render, screen, fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog"

describe("Dialog interaction with Sonner toasts", () => {
  it("does NOT dismiss the dialog when clicking a close button inside [data-sonner-toaster]", () => {
    const onOpenChange = vi.fn()
    render(
      <>
        <div data-sonner-toaster="">
          <div data-sonner-toast="">
            <span>Error toast</span>
            <button type="button" data-close-button="" aria-label="Close toast">
              ×
            </button>
          </div>
        </div>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Parallel Dispatch</DialogTitle>
            <DialogDescription>Choose agents</DialogDescription>
          </DialogContent>
        </Dialog>
      </>
    )

    const closeToastBtn = screen.getByLabelText("Close toast")
    fireEvent.pointerDown(closeToastBtn)
    fireEvent.mouseDown(closeToastBtn)
    fireEvent.click(closeToastBtn)

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
