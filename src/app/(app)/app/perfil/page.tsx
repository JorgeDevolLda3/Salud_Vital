import Link from "next/link";
import { notFound } from "next/navigation";

import { requirePatient } from "@/lib/auth";
import { Avatar, Card, CardTitle } from "@/components/ui/primitives";
import { IconChevronRight, IconShield } from "@/components/ui/icons";
import { AreaHeader } from "@/components/app/salud/area-header";
import { ArcoSection } from "@/components/app/perfil/arco-section";
import { PaymentMethods } from "@/components/app/perfil/payment-methods";
import { ProfileForm } from "@/components/app/perfil/profile-form";
import { SignOutButton } from "@/components/app/perfil/sign-out-button";
import { getProfile } from "@/server/queries/salud";

export const dynamic = "force-dynamic";

/** Perfil del paciente (spec §7.12, §13). */
export default async function PerfilPage() {
  const { patientId } = await requirePatient();
  const profile = await getProfile(patientId);
  if (!profile) notFound();

  return (
    <div className="pb-8">
      <AreaHeader title="Perfil" subtitle={`Expediente ${profile.folio}`} />

      <div className="space-y-4 px-5 pt-4">
        <Card className="flex items-center gap-3.5 p-4">
          <Avatar
            initials={profile.initials}
            color={profile.avatarColor}
            size={56}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate font-display text-[18px] font-bold leading-tight text-navy">
              {profile.name}
            </p>
            <p className="truncate text-[12.5px] text-muted">{profile.email}</p>
            <p className="mt-0.5 text-[12px] text-muted">
              {profile.ageLabel} · {profile.sexLabel} · {profile.birthLabel}
            </p>
          </div>
        </Card>

        <ProfileForm profile={profile} />

        <PaymentMethods
          methods={profile.paymentMethods}
          gateway={profile.gateway}
        />

        <Card className="p-4">
          <CardTitle>Privacidad</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-muted">
            Revisa tus consentimientos, las referencias internas vigentes y
            quién ha consultado tu información.
          </p>
          <Link
            href="/app/privacidad"
            className="sv-press mt-3 flex items-center gap-3 rounded-[14px] border border-line p-3 transition-colors hover:bg-bg"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] bg-ice text-blue">
              <IconShield size={19} />
            </span>
            <span className="min-w-0 flex-1 text-[13.5px] font-semibold text-navy">
              Ir a Privacidad
            </span>
            <IconChevronRight size={18} className="shrink-0 text-line-2" />
          </Link>
        </Card>

        <ArcoSection />

        <SignOutButton />
      </div>
    </div>
  );
}
