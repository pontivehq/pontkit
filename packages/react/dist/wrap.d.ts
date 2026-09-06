import { default as React } from 'react';
import { ProviderProps as ReactProviderProps } from './types';
export declare function wrap<T extends HTMLElement, P = {}>(tagName: string): React.ForwardRefExoticComponent<React.PropsWithoutRef<P & React.RefAttributes<T> & (P extends ReactProviderProps ? {
    children?: React.ReactNode;
} : {
    children?: React.ReactNode;
    fallback?: React.ReactNode | null;
})> & React.RefAttributes<T>>;
