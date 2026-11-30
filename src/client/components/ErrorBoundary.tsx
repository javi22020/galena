import { Component, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Logo } from './Logo'

interface Props {
  children: ReactNode
}

/** Catches a render error anywhere below it, so the window does not go blank. */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <Logo className="size-12" />
        <p className="text-muted-foreground">Something went wrong. Reloading usually fixes it.</p>
        <Button onClick={() => location.reload()}>Reload</Button>
      </div>
    )
  }
}
