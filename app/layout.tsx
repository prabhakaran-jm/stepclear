import './globals.css'

export const metadata = {
  title: 'StepClear — AI Doorway Accessibility Agent',
  description:
    'StepClear flags potential visible obstructions on a doorway route, using a Ring camera frame, Amazon Bedrock object detection and a deterministic route-overlap check, with human review.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-dash-dark text-slate-200">
        {children}
      </body>
    </html>
  )
}
