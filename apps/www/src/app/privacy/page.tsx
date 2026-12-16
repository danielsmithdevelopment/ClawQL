import { redirect } from 'next/navigation'

/** Launch links historically used /privacy; the policy lives at /privacy-policy. */
export default function PrivacyAliasPage() {
  redirect('/privacy-policy/')
}
