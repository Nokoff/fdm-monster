import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from "typeorm";

/**
 * Farm fork: a destination for print notifications (Telegram chat, ntfy topic, generic webhook or WhatsApp call).
 * `config` holds the channel-specific settings, including secrets; never send it to clients unmasked.
 */
@Entity()
export class NotificationChannel {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  name: string;

  /** "telegram" | "ntfy" | "webhook" | "whatsapp" */
  @Column({ type: "varchar" })
  type: string;

  @Column({ default: true })
  enabled: boolean;

  @Column({ type: "json", nullable: false, default: "{}" })
  config: Record<string, string>;

  /** Notification event keys this channel receives, e.g. ["print.completed", "print.failed"] */
  @Column({ type: "json", nullable: false, default: "[]" })
  events: string[];

  @Column({ default: true })
  attachSnapshot: boolean;

  @CreateDateColumn()
  createdAt: Date;
}
